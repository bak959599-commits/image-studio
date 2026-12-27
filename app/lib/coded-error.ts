/** 带有错误代码的业务错误：接口返回 {"error": message, "code": publicCode}，供界面区分原因 */
export class CodedError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly publicCode: string,
  ) {
    super(message);
  }
}
