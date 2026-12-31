import { randomUUID } from 'node:crypto';

export class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export const newId = (prefix) => `${prefix}_${randomUUID()}`;
