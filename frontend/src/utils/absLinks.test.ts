import { describe, expect, it } from 'vitest';
import { absEmbedUrl, absItemUrl } from './absLinks';

describe('Audiobookshelf links', () => {
  it('does not assume a base path', () => {
    expect(absItemUrl('http://abs.test', 'abc')).toBe('http://abs.test/item/abc');
    expect(absEmbedUrl('http://abs.test', 'abc')).toBe('http://abs.test/audiobook/abc/manage?tool=embed');
  });

  it('keeps a base path given in the server URL and drops trailing slashes', () => {
    expect(absItemUrl('http://abs.test/foobar/', 'abc')).toBe('http://abs.test/foobar/item/abc');
  });

  it('is empty until both the server URL and item ID are known', () => {
    expect(absItemUrl('', 'abc')).toBe('');
    expect(absItemUrl('http://abs.test', null)).toBe('');
    expect(absEmbedUrl(undefined, 'abc')).toBe('');
  });
});
