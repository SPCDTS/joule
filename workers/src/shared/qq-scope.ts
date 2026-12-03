import { Type } from "typebox";
import { Check } from "typebox/value";

export const QqConversationScope = Type.String({ pattern: "^(group|private):[1-9][0-9]{0,19}$" });
export const isQqConversationScope = (value: unknown): value is string => Check(QqConversationScope, value);
