import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module of the Cloudflare Worker
import { checkPatch, classify, moveTargets, multipartMeta } from '../gateway/src/policy.js';

const P = (s = '') => new URLSearchParams(s);

describe('gateway: which requests a shared folder allows', () => {
  it('lists only the children of one folder', () => {
    expect(classify('GET', '/drive/v3/files', P(`q=${encodeURIComponent("'abc_1-2' in parents and trashed = false")}`))).toEqual({ kind: 'list', folder: 'abc_1-2' });
    for (const q of [
      "name contains 'x'",
      "'abc' in parents and trashed = false or name contains 'x'",
      "'abc' in parents and (trashed = false)",
      "sharedWithMe = true",
      "'a' in parents or 'b' in parents and trashed = false",
    ]) expect(classify('GET', '/drive/v3/files', P(`q=${encodeURIComponent(q)}`)).kind).toBe('deny');
  });
  it('sorts file calls', () => {
    expect(classify('GET', '/drive/v3/files/F1', P('fields=id'))).toEqual({ kind: 'get', id: 'F1' });
    expect(classify('GET', '/drive/v3/files/F1', P('alt=media'))).toEqual({ kind: 'media', id: 'F1' });
    expect(classify('GET', '/drive/v3/files/root', P())).toEqual({ kind: 'get', id: 'root' });
    expect(classify('PATCH', '/drive/v3/files/F1', P())).toEqual({ kind: 'patch', id: 'F1' });
    expect(classify('DELETE', '/drive/v3/files/F1', P()).kind).toBe('deny');
    expect(classify('POST', '/drive/v3/files/F1/copy', P()).kind).toBe('deny');
    expect(classify('GET', '/drive/v3/files/F1/permissions', P()).kind).toBe('deny');
    expect(classify('POST', '/drive/v3/files/F1/permissions', P()).kind).toBe('deny');
    expect(classify('GET', '/drive/v3/about', P()).kind).toBe('deny');
    expect(classify('GET', '/drive/v3/changes', P()).kind).toBe('deny');
    expect(classify('GET', '/drive/v3/files/..%2Fabout', P()).kind).toBe('deny');
    expect(classify('POST', '/drive/v3/files/F1/comments', P())).toEqual({ kind: 'comment', id: 'F1' });
    expect(classify('POST', '/upload/drive/v3/files', P('uploadType=resumable'))).toEqual({ kind: 'upload', type: 'resumable' });
    expect(classify('POST', '/upload/drive/v3/files', P('uploadType=media')).kind).toBe('deny');
    expect(classify('PATCH', '/upload/drive/v3/files/F1', P('uploadType=multipart'))).toEqual({ kind: 'replace', id: 'F1', type: 'multipart' });
  });
});

describe('gateway: roles', () => {
  it('viewer may rename, star, rotate label; not delete, move or other fields', () => {
    expect(checkPatch('viewer', { name: 'x', starred: true, modifiedTime: 't', appProperties: { dsTurn: '1' } }, P())).toBeNull();
    expect(checkPatch('viewer', { appProperties: { dsDel: '1', dsDelAt: '1' } }, P())).toMatch(/delete/);
    expect(checkPatch('viewer', { trashed: true }, P())).toMatch(/trashed/);
    expect(checkPatch('viewer', { name: 'x' }, P('addParents=a&removeParents=b'))).toMatch(/move/);
    expect(checkPatch('viewer', { description: 'x' }, P())).toMatch(/description/);
  });
  it('admin may soft-delete and move, but not trash or set other labels', () => {
    expect(checkPatch('admin', { appProperties: { dsDel: '1', dsDelAt: '1' }, modifiedTime: 't' }, P())).toBeNull();
    expect(checkPatch('admin', {}, P('addParents=a&removeParents=b'))).toBeNull();
    expect(checkPatch('admin', { trashed: true }, P())).toMatch(/trashed/);
    expect(checkPatch('admin', { appProperties: { dsGrant: 'other' } }, P())).toMatch(/dsGrant/);
    expect(checkPatch('owner', { appProperties: { dsDel: '1' } }, P())).toBeNull();
    expect(moveTargets(P('addParents=a,b&removeParents=c'))).toEqual(['a', 'b', 'c']);
  });
});

describe('gateway: multipart metadata', () => {
  it('finds the JSON part and its byte range', () => {
    const meta = { name: 'ä.jpg', parents: ['P'] };
    const text = `--bb\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--bb\r\nContent-Type: image/jpeg\r\n\r\nDATA\r\n--bb--`;
    const bytes = new TextEncoder().encode(text);
    const r = multipartMeta(bytes, 'multipart/related; boundary=bb');
    expect(r.meta).toEqual(meta);
    expect(new TextDecoder().decode(bytes.subarray(r.from, r.to))).toBe(JSON.stringify(meta));
    expect(multipartMeta(bytes, 'multipart/related')).toBeNull();
  });
});
