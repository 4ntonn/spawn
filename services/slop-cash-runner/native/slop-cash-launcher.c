#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/magic.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { CGROUP_FD = 3, JOB_FD = 4, ROOT_FD = 5, CHECKOUT_FD = 6, BWRAP_FD = 7 };
static int kill_fd = -1;
static volatile sig_atomic_t stopping = 0;

static void fail(const char *code) {
  fprintf(stderr, "SLOP_CASH_LINUX_%s\n", code);
  exit(125);
}

static void write_all(int fd, const void *buffer, size_t size) {
  const char *cursor = buffer;
  while (size) {
    ssize_t count = write(fd, cursor, size);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) fail("WRITE");
    cursor += count;
    size -= (size_t)count;
  }
}

struct sha256 {
  uint32_t state[8];
  uint64_t bytes;
  size_t buffered;
  unsigned char block[64];
};

static uint32_t rotate_right(uint32_t word, unsigned int count) {
  return (word >> count) | (word << (32 - count));
}

static void sha256_block(struct sha256 *hash) {
  static const uint32_t constants[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  };
  uint32_t words[64];
  for (size_t i = 0; i < 16; i++) {
    const unsigned char *bytes = hash->block + i * 4;
    words[i] = (uint32_t)bytes[0] << 24 | (uint32_t)bytes[1] << 16 |
      (uint32_t)bytes[2] << 8 | (uint32_t)bytes[3];
  }
  for (size_t i = 16; i < 64; i++) {
    uint32_t x = words[i - 15], y = words[i - 2];
    uint32_t small0 = rotate_right(x, 7) ^ rotate_right(x, 18) ^ (x >> 3);
    uint32_t small1 = rotate_right(y, 17) ^ rotate_right(y, 19) ^ (y >> 10);
    words[i] = words[i - 16] + small0 + words[i - 7] + small1;
  }
  uint32_t a = hash->state[0], b = hash->state[1], c = hash->state[2], d = hash->state[3];
  uint32_t e = hash->state[4], f = hash->state[5], g = hash->state[6], h = hash->state[7];
  for (size_t i = 0; i < 64; i++) {
    uint32_t large1 = rotate_right(e, 6) ^ rotate_right(e, 11) ^ rotate_right(e, 25);
    uint32_t choice = (e & f) ^ (~e & g);
    uint32_t first = h + large1 + choice + constants[i] + words[i];
    uint32_t large0 = rotate_right(a, 2) ^ rotate_right(a, 13) ^ rotate_right(a, 22);
    uint32_t majority = (a & b) ^ (a & c) ^ (b & c);
    h = g; g = f; f = e; e = d + first;
    d = c; c = b; b = a; a = first + large0 + majority;
  }
  hash->state[0] += a; hash->state[1] += b; hash->state[2] += c; hash->state[3] += d;
  hash->state[4] += e; hash->state[5] += f; hash->state[6] += g; hash->state[7] += h;
}

static void sha256_init(struct sha256 *hash) {
  *hash = (struct sha256) { .state = {
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  } };
}

static void sha256_update(struct sha256 *hash, const void *buffer, size_t size) {
  const unsigned char *bytes = buffer;
  if (size > UINT64_MAX / 8 - hash->bytes) fail("HASH_LENGTH");
  hash->bytes += size;
  while (size) {
    size_t count = sizeof hash->block - hash->buffered;
    if (count > size) count = size;
    memcpy(hash->block + hash->buffered, bytes, count);
    hash->buffered += count; bytes += count; size -= count;
    if (hash->buffered == sizeof hash->block) {
      sha256_block(hash);
      hash->buffered = 0;
    }
  }
}

static void sha256_finish(struct sha256 *hash, char digest[72]) {
  uint64_t bits = hash->bytes * 8;
  hash->block[hash->buffered++] = 0x80;
  if (hash->buffered > 56) {
    memset(hash->block + hash->buffered, 0, sizeof hash->block - hash->buffered);
    sha256_block(hash);
    hash->buffered = 0;
  }
  memset(hash->block + hash->buffered, 0, 56 - hash->buffered);
  for (size_t i = 0; i < 8; i++) hash->block[63 - i] = (unsigned char)(bits >> (i * 8));
  sha256_block(hash);
  static const char hex[] = "0123456789abcdef";
  memcpy(digest, "sha256:", 7);
  for (size_t i = 0; i < 32; i++) {
    unsigned char byte = (unsigned char)(hash->state[i / 4] >> (24 - (i % 4) * 8));
    digest[7 + i * 2] = hex[byte >> 4];
    digest[8 + i * 2] = hex[byte & 15];
  }
  digest[71] = 0;
}

static unsigned long long number(const char *raw) {
  if (!raw || !*raw || (raw[0] == '0' && raw[1])) fail("NUMBER");
  for (const char *p = raw; *p; p++) if (*p < '0' || *p > '9') fail("NUMBER");
  errno = 0;
  unsigned long long value = strtoull(raw, NULL, 10);
  if (errno || value == 0 || value > 9007199254740991ULL) fail("NUMBER");
  return value;
}

static unsigned long long monotonic_us(void) {
  struct timespec value;
  if (clock_gettime(CLOCK_MONOTONIC, &value)) fail("CLOCK");
  return (unsigned long long)value.tv_sec * 1000000ULL + (unsigned long long)value.tv_nsec / 1000ULL;
}

static void read_at(int directory, const char *name, char *buffer, size_t size) {
  int fd = openat(directory, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (fd < 0) fail("READ");
  ssize_t count;
  do { count = read(fd, buffer, size - 1); } while (count < 0 && errno == EINTR);
  if (count < 0 || (size_t)count >= size - 1) fail("READ");
  buffer[count] = 0;
  if (close(fd)) fail("CLOSE");
}

static unsigned long long field(const char *name, const char *key) {
  char buffer[4096];
  read_at(CGROUP_FD, name, buffer, sizeof buffer);
  for (char *line = buffer; line && *line;) {
    char *next = strchr(line, '\n');
    if (next) *next++ = 0;
    size_t key_size = strlen(key);
    if (!strncmp(line, key, key_size) && line[key_size] == ' ') {
      const char *raw = line + key_size + 1;
      if (!strcmp(raw, "0")) return 0;
      return number(raw);
    }
    line = next;
  }
  fail("METER");
  return 0;
}

static int cancelled(void) {
  struct stat info;
  if (!fstatat(JOB_FD, "cancel", &info, AT_SYMLINK_NOFOLLOW)) return 1;
  if (errno != ENOENT) fail("CANCEL");
  return 0;
}

static void stop_tree(void) {
  if (kill_fd < 0 || pwrite(kill_fd, "1", 1, 0) != 1) fail("KILL");
}

static void stopped(int signal_number) {
  stopping = signal_number;
  if (kill_fd >= 0) { ssize_t ignored = write(kill_fd, "1", 1); (void)ignored; }
}

static void require_directory(int fd) {
  struct stat info;
  if (fstat(fd, &info) || !S_ISDIR(info.st_mode)) fail("DIRECTORY");
}

static void require_readonly(int fd) {
  struct statvfs info;
  require_directory(fd);
  if (fstatvfs(fd, &info) || !(info.f_flag & ST_RDONLY)) fail("BUNDLE_WRITABLE");
}

static void require_cgroup(void) {
  struct statfs info;
  require_directory(CGROUP_FD);
  if (fstatfs(CGROUP_FD, &info) || info.f_type != CGROUP2_SUPER_MAGIC) fail("CGROUP_V2");
  kill_fd = openat(CGROUP_FD, "cgroup.kill", O_WRONLY | O_CLOEXEC | O_NOFOLLOW);
  if (kill_fd < 0) fail("CGROUP_KILL");
}

static void require_limit(const char *name, const char *expected) {
  char buffer[256];
  read_at(CGROUP_FD, name, buffer, sizeof buffer);
  size_t size = strlen(buffer);
  if (size && buffer[size - 1] == '\n') buffer[size - 1] = 0;
  if (strcmp(buffer, expected)) fail("CGROUP_LIMIT");
}

static void empty_tree(void) {
  unsigned long long deadline = monotonic_us() + 5000000ULL;
  while (field("cgroup.events", "populated")) {
    stop_tree();
    if (monotonic_us() >= deadline) fail("TREE_NOT_EMPTY");
    struct timespec pause = { .tv_sec = 0, .tv_nsec = 10000000 };
    while (nanosleep(&pause, &pause) && errno == EINTR) {}
  }
}

static int output_file(const char *name) {
  int fd = openat(JOB_FD, name, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (fd < 0) fail("ARTIFACT");
  return fd;
}

struct retained_stream {
  int fd;
  unsigned long long bytes;
  unsigned long long dropped;
  struct sha256 hash;
};

static struct retained_stream open_retained_stream(const char *name) {
  struct retained_stream stream = { .fd = output_file(name) };
  sha256_init(&stream.hash);
  return stream;
}

static void retain_stream_bytes(struct retained_stream *stream, const void *bytes, size_t size,
                                unsigned long long limit) {
  if (stream->bytes > limit) fail("ARTIFACT_LIMIT");
  size_t retained = size;
  if (retained > limit - stream->bytes) retained = (size_t)(limit - stream->bytes);
  if (retained) {
    write_all(stream->fd, bytes, retained);
    sha256_update(&stream->hash, bytes, retained);
  }
  stream->bytes += retained;
  stream->dropped += size - retained;
}

static void retain_result(const char *reason, int exit_code,
                          unsigned long long elapsed_us, unsigned long long cpu_us,
                          unsigned long long memory_peak, struct retained_stream *output,
                          struct retained_stream *logs) {
  if (fsync(output->fd) || fsync(logs->fd) || close(output->fd) || close(logs->fd)) fail("FSYNC");
  char output_hash[72], log_hash[72];
  sha256_finish(&output->hash, output_hash);
  sha256_finish(&logs->hash, log_hash);
  char result[1024];
  int length = snprintf(result, sizeof result,
    "{\"version\":2,\"reason\":\"%s\",\"exit_code\":%d,\"wall_micros\":%llu,"
    "\"cpu_micros\":%llu,\"memory_peak_bytes\":%llu,\"output_bytes\":%llu,"
    "\"log_bytes\":%llu,\"output_hash\":\"%s\",\"log_hash\":\"%s\","
    "\"output_dropped_bytes\":%llu,\"log_dropped_bytes\":%llu,\"process_tree_empty\":true}\n",
    reason, exit_code, elapsed_us, cpu_us, memory_peak, output->bytes, logs->bytes,
    output_hash, log_hash, output->dropped, logs->dropped);
  if (length <= 0 || (size_t)length >= sizeof result) fail("RESULT");
  int fd = output_file("termination.stage");
  write_all(fd, result, (size_t)length);
  if (fsync(fd) || close(fd)) fail("FSYNC");
  struct stat info;
  if (!fstatat(JOB_FD, "termination.json", &info, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) fail("RESULT_EXISTS");
  if (renameat(JOB_FD, "termination.stage", JOB_FD, "termination.json") || fsync(JOB_FD)) fail("PUBLISH");
}

static void run_child(int out_pipe[2], int log_pipe[2], char **command, const char *disk_bytes,
                      pid_t expected_parent) {
  if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != expected_parent) _exit(125);
  int procs = openat(CGROUP_FD, "cgroup.procs", O_WRONLY | O_CLOEXEC | O_NOFOLLOW);
  char pid[32];
  int pid_length = snprintf(pid, sizeof pid, "%ld", (long)getpid());
  if (procs < 0 || pid_length <= 0 || write(procs, pid, (size_t)pid_length) != pid_length) _exit(125);
  close(procs);
  if (dup2(out_pipe[1], STDOUT_FILENO) < 0 || dup2(log_pipe[1], STDERR_FILENO) < 0) _exit(125);
  close(out_pipe[0]); close(out_pipe[1]); close(log_pipe[0]); close(log_pipe[1]);
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) _exit(125);
  char *arguments[128];
  size_t count = 0;
#define ARG(value) arguments[count++] = (char *)(value)
  ARG("bwrap"); ARG("--unshare-all"); ARG("--disable-userns"); ARG("--assert-userns-disabled");
  ARG("--uid"); ARG("65534"); ARG("--gid"); ARG("65534");
  ARG("--die-with-parent"); ARG("--new-session"); ARG("--cap-drop"); ARG("ALL");
  ARG("--clearenv");
  ARG("--ro-bind-fd"); ARG("5"); ARG("/");
  ARG("--ro-bind-fd"); ARG("6"); ARG("/template");
  ARG("--proc"); ARG("/proc"); ARG("--remount-ro"); ARG("/proc");
  ARG("--dev"); ARG("/dev"); ARG("--remount-ro"); ARG("/dev");
  ARG("--size"); ARG(disk_bytes); ARG("--tmpfs"); ARG("/work");
  ARG("--setenv"); ARG("PATH"); ARG("/opt/toolchain/bin:/opt/python/bin:/usr/local/bin:/usr/bin:/bin");
  ARG("--setenv"); ARG("HOME"); ARG("/work/home");
  ARG("--setenv"); ARG("XDG_CACHE_HOME"); ARG("/work/cache");
  ARG("--setenv"); ARG("TMPDIR"); ARG("/work/tmp");
  ARG("--setenv"); ARG("LANG"); ARG("C.UTF-8");
  ARG("--setenv"); ARG("GIT_CONFIG_NOSYSTEM"); ARG("1");
  ARG("--setenv"); ARG("GIT_CONFIG_GLOBAL"); ARG("/dev/null");
  ARG("--setenv"); ARG("GIT_TERMINAL_PROMPT"); ARG("0");
  ARG("--setenv"); ARG("UV_OFFLINE"); ARG("1");
  ARG("--setenv"); ARG("PYTHONNOUSERSITE"); ARG("1");
  ARG("--"); ARG("/bin/sh"); ARG("-c");
  ARG("set -eu; umask 077; mkdir -p /work/source /work/home /work/tmp /work/cache; "
      "cp -a -- /template/. /work/source/; chmod -R u+rwX -- /work/source; "
      "cd /work/source; exec /bin/bash -- \"$@\"");
  ARG("slop-cash-checkout");
  for (size_t i = 0; command[i]; i++) {
    if (count + 1 >= sizeof arguments / sizeof arguments[0]) _exit(125);
    ARG(command[i]);
  }
  arguments[count] = NULL;
#undef ARG
  char *environment[] = { "PATH=/usr/bin:/bin", NULL };
  for (int fd = 3; fd < 1024; fd++) if (fd != ROOT_FD && fd != CHECKOUT_FD && fd != BWRAP_FD) close(fd);
  if (fcntl(BWRAP_FD, F_SETFD, FD_CLOEXEC)) _exit(125);
  fexecve(BWRAP_FD, arguments, environment);
  _exit(125);
}

int main(int argc, char **argv) {
  umask(077);
  if (argc < 2) fail("ARGUMENTS");
  if (!strcmp(argv[1], "--check-readonly")) {
    if (argc != 2) fail("ARGUMENTS");
    require_readonly(ROOT_FD); require_readonly(CHECKOUT_FD);
    puts("{\"bundle_filesystem_readonly\":true}");
    return 0;
  }
  if (!strcmp(argv[1], "--probe")) {
    if (argc != 2) fail("ARGUMENTS");
    require_cgroup(); require_readonly(ROOT_FD); require_readonly(CHECKOUT_FD);
    if (field("cgroup.events", "populated")) fail("CGROUP_NOT_EMPTY");
    if (field("cpu.stat", "usage_usec")) fail("CGROUP_REUSED");
    char peak[64];
    read_at(CGROUP_FD, "memory.peak", peak, sizeof peak);
    int procs = openat(CGROUP_FD, "cgroup.procs", O_WRONLY | O_CLOEXEC | O_NOFOLLOW);
    if (procs < 0 || close(procs)) fail("CGROUP_PROCS");
    puts("{\"cgroup_v2\":true,\"bundle_filesystem_readonly\":true}");
    return 0;
  }
  if (strcmp(argv[1], "--run") || argc < 12 || strcmp(argv[10], "--")) fail("ARGUMENTS");
  unsigned long long max_cpu_ms = number(argv[2]);
  unsigned long long max_wall_ms = number(argv[3]);
  unsigned long long max_output = !strcmp(argv[4], "0") ? 0 : number(argv[4]);
  unsigned long long max_log = !strcmp(argv[5], "0") ? 0 : number(argv[5]);
  (void)number(argv[6]);
  (void)number(argv[7]);
  (void)number(argv[8]);
  struct sigaction action = { .sa_handler = stopped };
  sigemptyset(&action.sa_mask);
  if (sigaction(SIGTERM, &action, NULL) || sigaction(SIGINT, &action, NULL)) fail("SIGNAL");
  unsigned long long supervisor_parent = number(argv[9]);
  if (supervisor_parent > INT_MAX || prctl(PR_SET_PDEATHSIG, SIGTERM) || getppid() != (pid_t)supervisor_parent) fail("PARENT");
  require_cgroup(); require_readonly(ROOT_FD); require_readonly(CHECKOUT_FD); require_directory(JOB_FD);
  require_limit("memory.max", argv[7]); require_limit("memory.swap.max", "0");
  require_limit("memory.oom.group", "1"); require_limit("pids.max", argv[8]);
  require_limit("cpu.max", "100000 100000");
  if (field("cgroup.events", "populated")) fail("CGROUP_NOT_EMPTY");
  signal(SIGPIPE, SIG_IGN);
  struct retained_stream retained[2] = { open_retained_stream("output.bin"), open_retained_stream("log.bin") };
  int out_pipe[2], log_pipe[2];
  if (pipe2(out_pipe, O_CLOEXEC) || pipe2(log_pipe, O_CLOEXEC)) fail("PIPE");
  unsigned long long begin = monotonic_us();
  unsigned long long baseline_cpu = field("cpu.stat", "usage_usec");
  if (baseline_cpu != 0) fail("CGROUP_REUSED");
  const char *reason = "completed";
  pid_t child = -1;
  int child_done = 1, status = 0;
  if (cancelled()) reason = "cancelled";
  else if (stopping) reason = "supervisor_lost";
  else {
    pid_t parent = getpid();
    child = fork();
    if (child < 0) fail("FORK");
    if (child == 0) run_child(out_pipe, log_pipe, argv + 11, argv[6], parent);
    child_done = 0;
  }
  close(out_pipe[1]); close(log_pipe[1]);
  if (fcntl(out_pipe[0], F_SETFL, O_NONBLOCK) || fcntl(log_pipe[0], F_SETFL, O_NONBLOCK)) fail("PIPE");
  struct pollfd streams[2] = {
    { .fd = out_pipe[0], .events = POLLIN }, { .fd = log_pipe[0], .events = POLLIN }
  };
  while (!child_done || streams[0].fd >= 0 || streams[1].fd >= 0) {
    unsigned long long elapsed = monotonic_us() - begin;
    if (!strcmp(reason, "completed")) {
      if (cancelled()) reason = "cancelled";
      else if (stopping) reason = "supervisor_lost";
      else if (elapsed / 1000ULL >= max_wall_ms) reason = "wall_limit";
      else if (field("cpu.stat", "usage_usec") / 1000ULL >= max_cpu_ms) reason = "cpu_limit";
    }
    if (strcmp(reason, "completed")) stop_tree();
    int ready = poll(streams, 2, 10);
    if (ready < 0 && errno != EINTR) fail("POLL");
    for (int i = 0; i < 2; i++) {
      if (streams[i].fd < 0) continue;
      char bytes[8192];
      ssize_t count = read(streams[i].fd, bytes, sizeof bytes);
      if (count > 0) {
        unsigned long long limit = i ? max_log : max_output;
        if (retained[i].bytes + (size_t)count > limit) {
          if (!strcmp(reason, "completed")) reason = i ? "log_limit" : "output_limit";
          stop_tree();
        }
        retain_stream_bytes(&retained[i], bytes, (size_t)count, limit);
      } else if (!count) { close(streams[i].fd); streams[i].fd = -1; }
      else if (errno != EAGAIN && errno != EINTR) fail("PIPE_READ");
    }
    if (!child_done) {
      pid_t waited = waitpid(child, &status, WNOHANG);
      if (waited == child) { child_done = 1; stop_tree(); }
      else if (waited < 0 && errno != EINTR) fail("WAIT");
    }
  }
  stop_tree(); empty_tree();
  if (cancelled()) reason = "cancelled";
  int exit_code = child < 0 ? -1 : WIFEXITED(status) ? WEXITSTATUS(status) : -1;
  char memory[64];
  read_at(CGROUP_FD, "memory.peak", memory, sizeof memory);
  memory[strcspn(memory, "\n")] = 0;
  unsigned long long peak = !strcmp(memory, "0") ? 0 : number(memory);
  retain_result(reason, exit_code, monotonic_us() - begin,
                field("cpu.stat", "usage_usec"), peak, &retained[0], &retained[1]);
  return 0;
}
