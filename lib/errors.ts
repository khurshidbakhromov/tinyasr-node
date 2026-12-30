/**
 * What went wrong:
 * - `ERR_MODEL`: a model file is missing or not valid
 * - `ERR_LANGUAGE`: the model does not have the language, or none was given
 * - `ERR_AUDIO`: the audio cannot be read
 * - `ERR_DOWNLOAD`: a model could not be downloaded, or is not there and must not be
 * - `ERR_CLOSED`: the model or stream was closed
 * - `ERR_ENGINE`: the engine failed
 */
export type TinyAsrErrorCode = "ERR_MODEL" | "ERR_LANGUAGE" | "ERR_AUDIO" | "ERR_DOWNLOAD" | "ERR_CLOSED" | "ERR_ENGINE";

export class TinyAsrError extends Error {
  override readonly name = "TinyAsrError";
  readonly code: TinyAsrErrorCode;

  constructor(code: TinyAsrErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
