// Git and hooks share a pipe. Escape sequences may span arbitrary data events.
// Keep CR/LF, tabs and optional SGR styling. Never buffer control-string payloads.
const controls = /[[\p{Cc}--[\t\r\n]]\p{Bidi_Control}\p{Zl}\p{Zp}]/v;

// prek renders status backgrounds with a foreground color plus reverse video (e.g. 32;7).
// oxlint-disable-next-line no-control-regex -- match the literal SGR introducer
const basicStyle = /\x1b\[(?:[01];)?(?:[0-4]|7|27|3[0-7];7|[34][0-79]|9[0-7]|10[0-7])?m/g;

// Accept ordinary styling and indexed/RGB colors, excluding concealment and
// other modes that could obscure the CLI's own status messages.
function safeStyle(parameters: string) {
  if (!/^[0-9;]*$/.test(parameters)) return false;
  const codes = parameters.split(";").map(Number);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    if (code === 38 || code === 48) {
      const mode = codes[++i];
      const count = mode === 5 ? 1 : mode === 2 ? 3 : 0;
      if (!count || i + count >= codes.length) return false;
      for (let n = 0; n < count; n++) if (codes[++i]! > 255) return false;
    } else if (!(
      code <= 4 ||
      code === 7 || // reverse video
      code === 27 || // restore normal video
      (code >= 22 && code <= 24) ||
      (code >= 30 && code <= 49) ||
      (code >= 90 && code <= 97) ||
      (code >= 100 && code <= 107)
    ))
      return false;
  }
  return true;
}

export function createHookFilter(color: boolean) {
  let state: "text" | "escape" | "csi" | "string" | "terminator" | "intermediate" = "text";
  let parameters = "";
  return (chunk: string): string => {
    if (state === "text") {
      if (!controls.test(chunk)) return chunk;
      const unstyled = chunk.replace(basicStyle, "");
      if (!controls.test(unstyled)) return color ? chunk : unstyled;
    }
    let output = "";
    for (const char of chunk) {
      if (state === "string" || state === "terminator") {
        if (char === "\x07" || char === "\x9c" || (state === "terminator" && char === "\\")) {
          state = "text";
        } else {
          state = char === "\x1b" ? "terminator" : "string";
        }
      } else if (char === "\x1b") {
        state = "escape";
      } else if (char === "\n" || char === "\r") {
        state = "text";
        output += char;
      } else if (char === "\x9b" || (state === "escape" && char === "[")) {
        state = "csi";
        parameters = "";
      } else if (
        "\x90\x98\x9d\x9e\x9f".includes(char) ||
        (state === "escape" && "PX]^_".includes(char))
      ) {
        state = "string";
      } else if (state === "escape" || state === "intermediate") {
        state = char >= " " && char <= "/" ? "intermediate" : "text";
      } else if (state === "csi") {
        if (char >= "@" && char <= "~") {
          if (color && char === "m" && safeStyle(parameters)) {
            output += "\x1b[" + parameters + "m";
          }
          state = "text";
        } else if (parameters.length < 96) {
          parameters += char;
        } else {
          parameters = "!"; // Invalid until the final byte, even for an overlong sequence.
        }
      } else if (!controls.test(char)) {
        output += char;
      }
    }
    return output;
  };
}
