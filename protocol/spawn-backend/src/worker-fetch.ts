export type WorkerOutboundInit = Omit<RequestInit, "redirect">;

export function workerOutboundInit(init: WorkerOutboundInit = {}): RequestInit {
  return { ...init, redirect: "manual" };
}
