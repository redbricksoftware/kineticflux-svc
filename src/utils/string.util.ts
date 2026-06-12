export class StringUtil {
  static notUndefinedOrBlank<T>(value: T | undefined | null): value is T;
  static notUndefinedOrBlank(value: unknown): boolean {
    if (typeof value === 'number' || typeof value === 'boolean' || value instanceof Date || (typeof value === 'string' && value.trim() !== '')) {
      return true;
    }
    return false;
  }

  /**
   * Escapes LIKE-metacharacters in user-supplied input for use with
   * `LIKE :param ESCAPE '\'`.  Must escape `\` first (the escape char
   * itself), then `%` and `_`, so a literal backslash in the input is
   * not mis-interpreted as escaping the following character.
   * svc-36-F3 + svc-08-F2 fix.
   */
  static escapeLikeWildcards(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  }

  static isUndefinedOrBlank(value: string | undefined | null): boolean {
    return !StringUtil.notUndefinedOrBlank(value);
  }
}
