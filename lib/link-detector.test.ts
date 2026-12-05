import { describe, expect, test } from 'bun:test';
import { LinkDetector } from './link-detector';
import type { ILink } from './types';

function detector() {
  return new LinkDetector({
    buffer: {
      active: {
        getLine: (row: number) =>
          row === 0
            ? {
                length: 40,
                getCell: () => ({ getHyperlinkId: () => 0 }),
              }
            : undefined,
      },
    },
  });
}
const link: ILink = {
  text: 'https://example.com',
  range: { start: { x: 2, y: 0 }, end: { x: 20, y: 0 } },
  activate() {},
};

describe('terminal link user activation', () => {
  test('cold synchronous lookup returns before yielding, with provider precedence', () => {
    const links = detector();
    links.registerProvider({ provideLinks: (_, callback) => callback([link]) });
    links.registerProvider({
      provideLinks: (_, callback) => callback([{ ...link, text: 'https://other.example' }]),
    });
    expect(links.getLinkAtSync(3, 0)).toBe(link);
    expect(links.getLinkAtSync(30, 0)).toBeUndefined();
    expect(links.getLinkAtSync(-1, 0)).toBeUndefined();
    expect(links.getLinkAtSync(3, 1)).toBeUndefined();
    links.dispose();
  });

  test('asynchronous custom providers retain the existing async lookup', async () => {
    const links = detector();
    links.registerProvider({
      provideLinks: (_, callback) => queueMicrotask(() => callback([link])),
    });
    expect(links.getLinkAtSync(3, 0)).toBeUndefined();
    expect(await links.getLinkAt(3, 0)).toBe(link);
    links.dispose();
  });
});
