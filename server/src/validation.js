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

export const uuidSchema = z.string().uuid('Must be a valid UUID.');

export const nicknameSchema = z
  .object({
    nickname: z
      .string()
      .trim()
      .min(1, 'Nickname is required.')
      .max(config.maxNicknameLength, `Nickname must be ${config.maxNicknameLength} characters or fewer.`),
  })
  .strict();

export const createBoardSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, 'Board title is required.')
      .max(config.maxTitleLength, `Board title must be ${config.maxTitleLength} characters or fewer.`),
  })
  .strict();

export const createPageSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, 'Page title is required.')
      .max(config.maxTitleLength, `Page title must be ${config.maxTitleLength} characters or fewer.`)
      .optional(),
  })
  .strict();

const pointSchema = z
  .object({
    x: coordSchema,
    y: coordSchema,
  })
  .strict();

const rectPropsSchema = z
  .object({
    x: coordSchema,
    y: coordSchema,
    w: sizeSchema,
    h: sizeSchema,
    stroke: hexColorSchema,
    fill: fillColorSchema,
    strokeWidth: strokeWidthSchema,
  })
  .strict();

const circlePropsSchema = z
  .object({
    x: coordSchema,
    y: coordSchema,
    r: sizeSchema,
    stroke: hexColorSchema,
    fill: fillColorSchema,
    strokeWidth: strokeWidthSchema,
  })
  .strict();

const textPropsSchema = z
  .object({
    x: coordSchema,
    y: coordSchema,
    text: z.string().trim().min(1, 'Text cannot be empty.').max(config.maxTextLength),
    fill: hexColorSchema,
    fontSize: fontSizeSchema,
  })
  .strict();

const strokePropsSchema = z
  .object({
    points: z.array(pointSchema).min(2).max(config.maxStrokePoints),
    stroke: hexColorSchema,
    strokeWidth: strokeWidthSchema,
    offsetX: coordSchema.default(0),
    offsetY: coordSchema.default(0),
  })
  .strict();

export const objectTypePropsSchema = {
  rect: rectPropsSchema,
  circle: circlePropsSchema,
  text: textPropsSchema,
  stroke: strokePropsSchema,
};

export const createObjectSchema = z
  .object({
    clientOpId: uuidSchema,
    objectId: uuidSchema.optional(),
    pageId: uuidSchema,
    type: z.enum(['rect', 'circle', 'text', 'stroke']),
    props: z.record(z.unknown()),
    title: z.string().trim().min(1).max(80).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const parser = objectTypePropsSchema[val.type];
    const parsed = parser.safeParse(val.props);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          ...issue,
          path: ['props', ...issue.path],
        });
      }
    }
  });

const rectPatchSchema = rectPropsSchema.partial().strict();
const circlePatchSchema = circlePropsSchema.partial().strict();
const textPatchSchema = textPropsSchema.partial().strict();
const strokePatchSchema = z
  .object({
    stroke: hexColorSchema.optional(),
    strokeWidth: strokeWidthSchema.optional(),
    offsetX: coordSchema.optional(),
    offsetY: coordSchema.optional(),
  })
  .strict();

export const objectPatchSchemas = {
  rect: rectPatchSchema,
  circle: circlePatchSchema,
  text: textPatchSchema,
  stroke: strokePatchSchema,
};

export const updateObjectSchema = z
  .object({
    clientOpId: uuidSchema,
    objectId: uuidSchema,
    patch: z.record(z.unknown()),
    title: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export const deleteObjectSchema = z
  .object({
    clientOpId: uuidSchema,
    objectId: uuidSchema,
    title: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export const joinBoardSchema = z
  .object({
    boardId: uuidSchema,
    lastSeq: z.number().int().min(0).optional(),
  })
  .strict();

export const previewObjectSchema = z
  .object({
    boardId: uuidSchema,
    pageId: uuidSchema,
    object: z.object({
      id: z.string().min(1).max(80),
      type: z.enum(['rect', 'circle', 'text', 'stroke']),
      props: z.record(z.unknown()),
    }),
  })
  .strict();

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
  return err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
}
