import { ValidationError } from "@chat-adapter/shared";

export const REJECTED = Symbol("rejected with a ValidationError");

export const attempt = <T>(build: () => T): T | typeof REJECTED => {
  try {
    return build();
  } catch (error) {
    if (error instanceof ValidationError) {
      return REJECTED;
    }
    throw error;
  }
};
