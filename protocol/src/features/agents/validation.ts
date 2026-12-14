import type { CreateAgentInput, ModelRoute } from "../../api/types";
import { hasVisibleLabel, hasVisibleText } from "../../api/visibleText";
export const utf8Bytes = (text: string) =>
  new TextEncoder().encode(text).length;
export function modelUsable(model: ModelRoute) {
  return (
    model.enabled &&
    model.purpose === "generation" &&
    model.authorized !== false &&
    model.configured !== false &&
    model.available !== false &&
    model.pricing_version !== null &&
    model.input_micro_usd_per_token !== null &&
    model.output_micro_usd_per_token !== null
  );
}
export function validateAgent(input: CreateAgentInput, models: ModelRoute[]) {
  const errors: Record<string, string> = {};
  if (!hasVisibleLabel(input.name)) errors.name = "Name is required";
  else if (Array.from(input.name).length > 100)
    errors.name = "Use at most 100 characters";
  if (!hasVisibleText(input.system_instructions))
    errors.system_instructions = "Instructions are required";
  else if (utf8Bytes(input.system_instructions) > 8192)
    errors.system_instructions = "Instructions exceed 8 KiB of UTF-8 text";
  if (utf8Bytes(input.backstory) > 8192)
    errors.backstory = "Backstory exceeds 8 KiB of UTF-8 text";
  const model = models.find((m) => m.route_id === input.model_route_id);
  if (!model || !modelUsable(model))
    errors.model_route_id =
      "Choose an enabled, configured and priced generation model";
  return errors;
}
