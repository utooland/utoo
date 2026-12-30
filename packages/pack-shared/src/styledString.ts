import picocolors from "picocolors";
import {
  decodeMagicIdentifier,
  MAGIC_IDENTIFIER_REGEX,
} from "./magicIdentifier";

export type StyledString =
  | {
      type: "text";
      value: string;
    }
  | {
      type: "code";
      value: string;
    }
  | {
      type: "strong";
      value: string;
    }
  | {
      type: "stack";
      value: StyledString[];
    }
  | {
      type: "line";
      value: StyledString[];
    };

export function renderStyledStringToErrorAnsi(
  string: StyledString,
  forceColor?: boolean,
): string {
  const { bold, green, magenta, red } =
    forceColor === undefined ? picocolors : picocolors.createColors(forceColor);

  function decodeMagicIdentifiers(str: string): string {
    return str.replaceAll(MAGIC_IDENTIFIER_REGEX, (ident) => {
      try {
        return magenta(`{${decodeMagicIdentifier(ident)}}`);
      } catch (e) {
        return magenta(`{${ident} (decoding failed: ${e})}`);
      }
    });
  }

  switch (string.type) {
    case "text":
      return decodeMagicIdentifiers(string.value);
    case "strong":
      return bold(red(decodeMagicIdentifiers(string.value)));
    case "code":
      return green(decodeMagicIdentifiers(string.value));
    case "line":
      return string.value
        .map((item) => renderStyledStringToErrorAnsi(item, forceColor))
        .join("");
    case "stack":
      return string.value
        .map((item) => renderStyledStringToErrorAnsi(item, forceColor))
        .join("\n");
    default:
      throw new Error("Unknown StyledString type", string);
  }
}
