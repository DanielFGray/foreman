// Reading a failed call: the words of its cause, and the contract error behind it.
// The words a failed Exit's cause gives: a tagged error's detail or message,
// a defect, or an interruption.
export const causeReason = (cause) => {
  const reasons = (Array.isArray(cause) ? cause : [cause]).map((part) => {
    if (part?._tag === "Fail") return reasonOf(part.error);
    if (part?._tag === "Die") return reasonOf(part.defect);
    if (part?._tag === "Interrupt") return "interrupted";
    return reasonOf(part);
  });
  return reasons.join("; ") || "failed";
};

// A failed call's Error: the reason as its message, and the `_tag` of the
// contract error that failed it (`tag`, absent for a defect or a lost
// connection), so a view can tell one refusal from another without reading words.
export const causeError = (cause) => {
  const failure = (Array.isArray(cause) ? cause : [cause]).find((part) => part?._tag === "Fail");
  const error = new Error(causeReason(cause));
  error.tag = failure?.error?._tag;
  return error;
};

export const reasonOf = (error) => {
  if (typeof error === "string") return error;
  if (error === null || typeof error !== "object") return String(error);
  return error.detail ?? error.message ?? error.reason ?? JSON.stringify(error);
};
