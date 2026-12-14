import '../src/runtime.ts';
import type {
  PrivateAgentRuntimePort,
  PrivateAgentSelector,
} from '../src/private-agent-contract.ts';
import type { PrivateAgentFixtureAuthority } from './private-agent-mounted-cloudflare.ts';
interface Env {
  RUNTIME: PrivateAgentRuntimePort;
  PRIVATE_AGENTS: PrivateAgentFixtureAuthority;
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const input = (await request.json()) as {
        selector: PrivateAgentSelector;
        scenario?: string;
      };
      const route = new URL(request.url).pathname;
      const value =
        route === '/configure'
          ? await env.PRIVATE_AGENTS.configure(
              input.selector,
              input.scenario ?? 'normal',
            )
          : route === '/snapshot'
            ? await env.PRIVATE_AGENTS.snapshot(input.selector)
            : route === '/send'
              ? await env.RUNTIME.send(input.selector)
              : route === '/read'
                ? await env.RUNTIME.read(input.selector)
                : null;
      return Response.json(value);
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : 'fixture_error' },
        { status: 409 },
      );
    }
  },
};
