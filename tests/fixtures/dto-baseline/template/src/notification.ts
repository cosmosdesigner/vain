import type { AccountDto } from "./account.ts";

export function notificationRecipient(account: AccountDto): string {
  return account.displayName;
}
