/** Normalize public Responses API shapes that the ChatGPT Plus upstream rejects. */
export function normalizeResponsesRequest(input: any): any {
  let changed = false;
  let normalizedInput = input.input;

  // These are valid public Responses API sampling controls, but the ChatGPT
  // Plus transport rejects them (notably with "Unsupported parameter:
  // temperature"). They cannot be emulated by the gateway, so accept and
  // intentionally ignore them just like the Chat Completions adapter does.
  const { temperature: _temperature, top_p: _topP, ...withoutSampling } = input;
  if ("temperature" in input || "top_p" in input) changed = true;

  // The public Responses API accepts a plain string, while the Plus transport
  // requires the equivalent array form.
  if (typeof normalizedInput === "string") {
    normalizedInput = [
      {
        role: "user",
        content: [{ type: "input_text", text: normalizedInput }],
      },
    ];
    changed = true;
  } else if (Array.isArray(normalizedInput)) {
    normalizedInput = normalizedInput.map((item: any) => {
      // api.openai.com accepts system input messages, but the ChatGPT backend
      // rejects them with "System messages are not allowed". Developer has
      // the same instruction precedence for this transport.
      if (item?.role === "system") {
        changed = true;
        return { ...item, role: "developer" };
      }
      return item;
    });
  }

  return changed ? { ...withoutSampling, input: normalizedInput } : input;
}
