import { z } from 'zod';
import { config } from './config.js';

const hexColorSchema = z
  .string()
  .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, 'Color must be a valid hex code.')
  .transform((v) => v.toLowerCase());

const fillColorSchema = z.union([hexColorSchema, z.literal('transparent')]);

const coordSchema = z.number().finite().min(-100000).max(100000);
const sizeSchema = z.number().finite().min(1).max(20000);
const strokeWidthSchema = z.number().finite().min(1).max(40);
const fontSizeSchema = z.number().finite().min(10).max(96);

export const uuidSchema = z.uuid('Must be a valid UUID.');

export const nicknameSchema = z.strictObject({
  nickname: z
    .string()
    .trim()
    .min(1, 'Nickname is required.')
    .max(config.maxNicknameLength, `Nickname must be ${config.maxNicknameLength} characters or fewer.`),
});

export const createBoardSchema = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1, 'Board title is required.')
    .max(config.maxTitleLength, `Board title must be ${config.maxTitleLength} characters or fewer.`),
});

export const createPageSchema = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1, 'Page title is required.')
    .max(config.maxTitleLength, `Page title must be ${config.maxTitleLength} characters or fewer.`)
    .optional(),
});

const pointSchema = z.strictObject({
  x: coordSchema,
  y: coordSchema,
});

const rectPropsSchema = z.strictObject({
  x: coordSchema,
  y: coordSchema,
  w: sizeSchema,
  h: sizeSchema,
  stroke: hexColorSchema,
  fill: fillColorSchema,
  strokeWidth: strokeWidthSchema,
});

const circlePropsSchema = z.strictObject({
  x: coordSchema,
  y: coordSchema,
  r: sizeSchema,
  stroke: hexColorSchema,
  fill: fillColorSchema,
  strokeWidth: strokeWidthSchema,
});

const textPropsSchema = z.strictObject({
  x: coordSchema,
  y: coordSchema,
  text: z.string().trim().min(1, 'Text cannot be empty.').max(config.maxTextLength),
  fill: hexColorSchema,
  fontSize: fontSizeSchema,
});

const strokePropsSchema = z.strictObject({
  points: z.array(pointSchema).min(2).max(config.maxStrokePoints),
  stroke: hexColorSchema,
  strokeWidth: strokeWidthSchema,
  offsetX: coordSchema.default(0),
  offsetY: coordSchema.default(0),
});

export const objectTypePropsSchema = {
  rect: rectPropsSchema,
  circle: circlePropsSchema,
  text: textPropsSchema,
  stroke: strokePropsSchema,
};

export const createObjectSchema = z
  .strictObject({
    clientOpId: uuidSchema,
    objectId: uuidSchema.optional(),
    pageId: uuidSchema,
    type: z.enum(['rect', 'circle', 'text', 'stroke']),
    props: z.record(z.string(), z.unknown()),
    title: z.string().trim().min(1).max(80).optional(),
  })
  .superRefine((val, ctx) => {
    const parser = objectTypePropsSchema[val.type];
    const parsed = parser.safeParse(val.props);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: 'custom',
          message: issue.message,
          path: ['props', ...issue.path],
        });
      }
    }
  });

const rectPatchSchema = z.strictObject(rectPropsSchema.partial().shape);
const circlePatchSchema = z.strictObject(circlePropsSchema.partial().shape);
const textPatchSchema = z.strictObject(textPropsSchema.partial().shape);
const strokePatchSchema = z.strictObject({
  stroke: hexColorSchema.optional(),
  strokeWidth: strokeWidthSchema.optional(),
  offsetX: coordSchema.optional(),
  offsetY: coordSchema.optional(),
});

export const objectPatchSchemas = {
  rect: rectPatchSchema,
  circle: circlePatchSchema,
  text: textPatchSchema,
  stroke: strokePatchSchema,
};

export const updateObjectSchema = z.strictObject({
  clientOpId: uuidSchema,
  objectId: uuidSchema,
  patch: z.record(z.string(), z.unknown()),
  title: z.string().trim().min(1).max(80).optional(),
});

export const deleteObjectSchema = z.strictObject({
  clientOpId: uuidSchema,
  objectId: uuidSchema,
  title: z.string().trim().min(1).max(80).optional(),
});

export const joinBoardSchema = z.strictObject({
  boardId: uuidSchema,
  lastSeq: z.number().int().min(0).optional(),
});

export const previewObjectSchema = z.strictObject({
  boardId: uuidSchema,
  pageId: uuidSchema,
  object: z.object({
    id: z.string().min(1).max(80),
    type: z.enum(['rect', 'circle', 'text', 'stroke']),
    props: z.record(z.string(), z.unknown()),
  }),
});

export function parseObjectProps(type, rawProps) {
  const schema = objectTypePropsSchema[type];
  if (!schema) throw new Error(`Unsupported object type: ${type}`);
  return schema.parse(rawProps);
}

export function parseObjectPatch(type, rawPatch) {
  const schema = objectPatchSchemas[type];
  if (!schema) throw new Error(`Unsupported object type: ${type}`);
  return schema.parse(rawPatch);
}

export function formatZodError(err) {
  return err.issues.map((i) => `${i.path.map(String).join('.') || 'body'}: ${i.message}`).join('; ');
}
