#!/bin/sh
set -eu
test "$#" -eq 1 || { printf '%s\n' 'usage: build-launcher.sh OUTPUT' >&2; exit 2; }
native_directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec cc -std=c11 -Wall -Wextra -Werror -O2 -fstack-protector-strong \
  -D_FORTIFY_SOURCE=2 "$native_directory/slop-cash-launcher.c" -o "$1"
