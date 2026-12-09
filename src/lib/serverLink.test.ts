import { describe, it, expect } from 'vitest';
import { statusAfterCheck, checkEveryMs } from './serverLink';

describe('statusAfterCheck', () => {
  it('a first failed check means not connected straight away', () => {
    expect(statusAfterCheck('checking', false, 1)).toBe('disconnected');
    expect(statusAfterCheck('checking', true, 0)).toBe('connected');
  });
  it('one blip does not drop a working connection, two in a row do', () => {
    expect(statusAfterCheck('connected', false, 1)).toBe('connected');
    expect(statusAfterCheck('connected', false, 2)).toBe('disconnected');
  });
  it('comes back as soon as the server answers', () => {
    expect(statusAfterCheck('disconnected', true, 0)).toBe('connected');
    expect(statusAfterCheck('disconnected', false, 5)).toBe('disconnected');
  });
  it('checks more often while down', () => {
    expect(checkEveryMs('disconnected')).toBeLessThan(checkEveryMs('connected'));
  });
});
