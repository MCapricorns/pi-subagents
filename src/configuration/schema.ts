import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

/** Preserve enum inference when Pi's JSON Schema helpers are nested in TypeBox. */
export const stringEnum = <const T extends readonly string[]>(values: T, options?: { description?: string; default?: T[number] }) =>
	Type.Unsafe<T[number]>(StringEnum(values, options));

/** Shared tool-parameter shorthands for the parent and member Swarm tools. */
export const reqStr = (description: string) => Type.String({ minLength: 1, pattern: "\\S", description });
export const optStr = (description: string) => Type.Optional(Type.String({ description }));
export const optBool = (description: string) => Type.Optional(Type.Boolean({ description }));
const optInt = (minimum: number, description: string, maximum?: number) => Type.Optional(Type.Integer({ minimum, ...(maximum ? { maximum } : {}), description }));

/** `swarm_board` parameters; only the channel/author filter wording differs between coordinator and members. */
export const boardReadParams = (descriptions: { channel: string; from: string }) => Type.Object({
	since: optInt(0, "Read posts strictly after this sequence number."),
	seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 50, description: "Fetch specific sequence numbers." })),
	channel: optStr(descriptions.channel),
	from: optStr(descriptions.from),
	limit: optInt(1, "Maximum number of posts to return.", 100),
	tail: optInt(1, "Return only the newest N matching posts.", 100),
});
