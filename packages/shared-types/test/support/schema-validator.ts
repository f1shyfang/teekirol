import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Validator for the JSON Schema subset used by `schemas/v1`.
 *
 * The schemas are the cross-language contract, so the TypeScript tests check fixtures
 * against the schemas themselves rather than only against the zod schemas. Supported
 * keywords: type, properties, required, additionalProperties: false, items, minItems,
 * maxItems, uniqueItems, enum, const, pattern, minLength, maxLength, minimum, maximum,
 * format (uuid, date-time), $defs, local and file-relative $ref, oneOf, anyOf, allOf.
 */
export type JsonSchema = Record<string, unknown>;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function isDateTime(value: string): boolean {
  if (!DATE_TIME_PATTERN.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

export class SchemaRegistry {
  private readonly cache = new Map<string, JsonSchema>();

  constructor(private readonly directory: string) {}

  load(name: string): JsonSchema {
    const fileName = name.endsWith('.json') ? name : `${name}.schema.json`;
    const cached = this.cache.get(fileName);
    if (cached) return cached;
    const schema = JSON.parse(readFileSync(resolve(this.directory, fileName), 'utf8')) as JsonSchema;
    this.cache.set(fileName, schema);
    return schema;
  }

  /** Violations for `instance`; empty means the document satisfies the schema. */
  validate(instance: unknown, name: string): string[] {
    const fileName = name.endsWith('.json') ? name : `${name}.schema.json`;
    return this.validateAgainst(instance, this.load(fileName), fileName, '$');
  }

  private resolveRef(reference: string, currentFile: string): { schema: JsonSchema; file: string } {
    const [filePart, pointer = ''] = reference.split('#');
    const file = filePart === '' ? currentFile : filePart;
    let target: unknown = this.load(file);
    for (const rawToken of pointer.split('/')) {
      if (rawToken === '') continue;
      const token = rawToken.replace(/~1/g, '/').replace(/~0/g, '~');
      if (typeof target !== 'object' || target === null || !(token in (target as Record<string, unknown>))) {
        throw new Error(`unresolvable $ref ${reference} in ${currentFile}`);
      }
      target = (target as Record<string, unknown>)[token];
    }
    return { schema: target as JsonSchema, file };
  }

  private validateAgainst(instance: unknown, schema: JsonSchema, currentFile: string, path: string): string[] {
    const errors: string[] = [];

    if (typeof schema.$ref === 'string') {
      const resolved = this.resolveRef(schema.$ref, currentFile);
      return this.validateAgainst(instance, resolved.schema, resolved.file, path);
    }

    if (Array.isArray(schema.allOf)) {
      for (const subSchema of schema.allOf as JsonSchema[]) {
        errors.push(...this.validateAgainst(instance, subSchema, currentFile, path));
      }
    }

    if (Array.isArray(schema.anyOf)) {
      const anyMatch = (schema.anyOf as JsonSchema[]).some(
        (subSchema) => this.validateAgainst(instance, subSchema, currentFile, path).length === 0,
      );
      if (!anyMatch) errors.push(`${path}: matches none of the allowed forms`);
    }

    if (Array.isArray(schema.oneOf)) {
      const matches = (schema.oneOf as JsonSchema[]).filter(
        (subSchema) => this.validateAgainst(instance, subSchema, currentFile, path).length === 0,
      );
      if (matches.length !== 1) {
        errors.push(`${path}: must match exactly one allowed form, matched ${matches.length}`);
      }
    }

    if ('const' in schema && instance !== schema.const) {
      errors.push(`${path}: must be ${JSON.stringify(schema.const)}`);
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(instance)) {
      errors.push(`${path}: ${JSON.stringify(instance)} is not one of ${JSON.stringify(schema.enum)}`);
    }

    if (typeof schema.type === 'string' && !matchesType(instance, schema.type)) {
      errors.push(`${path}: expected ${schema.type}, got ${typeName(instance)}`);
      return errors;
    }

    if (typeof instance === 'string') {
      if (typeof schema.minLength === 'number' && instance.length < schema.minLength) {
        errors.push(`${path}: shorter than ${schema.minLength} characters`);
      }
      if (typeof schema.maxLength === 'number' && instance.length > schema.maxLength) {
        errors.push(`${path}: longer than ${schema.maxLength} characters`);
      }
      if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(instance)) {
        errors.push(`${path}: ${JSON.stringify(instance)} does not match ${schema.pattern}`);
      }
      if (schema.format === 'uuid' && !UUID_PATTERN.test(instance)) {
        errors.push(`${path}: ${JSON.stringify(instance)} is not a UUID`);
      }
      if (schema.format === 'date-time' && !isDateTime(instance)) {
        errors.push(`${path}: ${JSON.stringify(instance)} is not an RFC 3339 timestamp`);
      }
    }

    if (typeof instance === 'number') {
      if (typeof schema.minimum === 'number' && instance < schema.minimum) {
        errors.push(`${path}: ${instance} is less than ${schema.minimum}`);
      }
      if (typeof schema.maximum === 'number' && instance > schema.maximum) {
        errors.push(`${path}: ${instance} is greater than ${schema.maximum}`);
      }
    }

    if (Array.isArray(instance)) {
      if (typeof schema.minItems === 'number' && instance.length < schema.minItems) {
        errors.push(`${path}: fewer than ${schema.minItems} items`);
      }
      if (typeof schema.maxItems === 'number' && instance.length > schema.maxItems) {
        errors.push(`${path}: more than ${schema.maxItems} items`);
      }
      if (schema.uniqueItems === true) {
        const encoded = instance.map((item) => JSON.stringify(item));
        if (new Set(encoded).size !== encoded.length) errors.push(`${path}: items are not unique`);
      }
      const itemSchema = schema.items;
      if (typeof itemSchema === 'object' && itemSchema !== null && !Array.isArray(itemSchema)) {
        instance.forEach((item, index) => {
          errors.push(...this.validateAgainst(item, itemSchema as JsonSchema, currentFile, `${path}[${index}]`));
        });
      }
    }

    if (typeof instance === 'object' && instance !== null && !Array.isArray(instance)) {
      const record = instance as Record<string, unknown>;
      const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
      for (const key of required) {
        if (!(key in record)) errors.push(`${path}: missing required property ${JSON.stringify(key)}`);
      }
      const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
      for (const [key, value] of Object.entries(record)) {
        if (key in properties) {
          errors.push(...this.validateAgainst(value, properties[key], currentFile, `${path}.${key}`));
        } else if (schema.additionalProperties === false) {
          errors.push(`${path}: unexpected property ${JSON.stringify(key)}`);
        }
      }
    }

    return errors;
  }
}
