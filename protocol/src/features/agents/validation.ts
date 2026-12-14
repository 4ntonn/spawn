import type { CreateAgentInput, ModelRoute } from "../../api/types";
import { hasVisibleText } from "../../api/visibleText";

const tokenPrice = /^\d+(?:\.\d+)?$/;
export const utf8Bytes = (text: string) =>
  new TextEncoder().encode(text).length;
export function modelUsable(model: ModelRoute) {
  return (
    model.enabled &&
    model.purpose === "generation" &&
    model.authorized !== false &&
    model.configured !== false &&
    model.available !== false &&
    typeof model.pricing_version === "string" &&
    hasVisibleText(model.pricing_version) &&
    typeof model.input_micro_usd_per_token === "string" &&
    tokenPrice.test(model.input_micro_usd_per_token) &&
    typeof model.output_micro_usd_per_token === "string" &&
    tokenPrice.test(model.output_micro_usd_per_token)
  );
}
export function validateAgent(input: CreateAgentInput, models: ModelRoute[]) {
  const errors: Record<string, string> = {};
  if (!input.name.trim()) errors.name = "Name is required";
  else if (Array.from(input.name).length > 100)
    errors.name = "Use at most 100 characters";
  if (!input.system_instructions.trim())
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
