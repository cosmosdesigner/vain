import type { AccountDto } from "./account.ts";

export function profileLabel(account: AccountDto): string {
  return account.displayName;
}
