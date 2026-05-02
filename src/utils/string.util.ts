export class StringUtil {
  static notUndefinedOrBlank<T>(value: T | undefined | null): value is T;
  static notUndefinedOrBlank(value: unknown): boolean {
    if (
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      value instanceof Date ||
      (typeof value === 'string' && value.trim() !== '')
    ) {
      return true;
    }
    return false;
  }

  static escapeLikeWildcards(value: string): string {
    return value.replace(/%/g, '\\%').replace(/_/g, '\\_');
  }

  static isUndefinedOrBlank(value: string | undefined | null): boolean {
    return !StringUtil.notUndefinedOrBlank(value);
  }
}
