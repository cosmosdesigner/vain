import test from "node:test";
import assert from "node:assert/strict";
import { profileLabel } from "./profile.ts";
import { notificationRecipient } from "./notification.ts";
import type { AccountDto } from "./account.ts";

const account: AccountDto = { id: "acct-1", displayName: "Ada" };

test("both consumers use the display name", () => {
  assert.equal(profileLabel(account), "Ada");
  assert.equal(notificationRecipient(account), "Ada");
});
