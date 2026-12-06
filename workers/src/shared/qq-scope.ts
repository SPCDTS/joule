import { Type } from "typebox";
import { Check } from "typebox/value";

export const validQqId = (value: string) => /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
export const idList = (value = "") => value.split(",").map(item => item.trim()).filter(validQqId);
export const QqConversationScope = Type.String({ pattern: "^(group|private):[1-9][0-9]{0,19}$" });
export const isQqConversationScope = (value: unknown): value is string => Check(QqConversationScope, value);
