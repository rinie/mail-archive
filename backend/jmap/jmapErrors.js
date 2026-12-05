// A JMAP method-level error (RFC 8620 section 3.6.2), answered as
// ["error", { type, description }, callId] rather than failing the request.
class MethodError extends Error {
  constructor(type, description) {
    super(description || type);
    this.type = type;
  }
}

module.exports = { MethodError };
