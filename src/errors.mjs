/** 业务错误：HTTP 层据此映射状态码，测试可直接断言 code。 */
export class DomainError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function fail(code, message, status = 400, details) {
  throw new DomainError(code, message, status, details);
}
