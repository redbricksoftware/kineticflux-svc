"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const zod_1 = require("zod");
const Input1 = zod_1.z.object({ componentId: zod_1.z.string().min(1) }).strict();
console.log('Input1 (string min 1):', JSON.stringify(zod_1.z.toJSONSchema(Input1), null, 2));
const Input2 = zod_1.z.object({ componentId: zod_1.z.string() }).strict();
console.log('Input2 (string):', JSON.stringify(zod_1.z.toJSONSchema(Input2), null, 2));
const Input3 = zod_1.z.object({
    vertexId: zod_1.z.string().min(1),
    fieldName: zod_1.z.string().min(1),
    value: zod_1.z.union([zod_1.z.string(), zod_1.z.number(), zod_1.z.boolean(), zod_1.z.null(), zod_1.z.object({ variableName: zod_1.z.string().min(1) }).strict()]),
}).strict();
console.log('Input3 (set_field_value):', JSON.stringify(zod_1.z.toJSONSchema(Input3), null, 2));
//# sourceMappingURL=zod-debug.js.map