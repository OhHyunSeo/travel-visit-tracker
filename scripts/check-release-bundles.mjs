// Check the two Expo exports before considering a native release candidate.
// Hermes can overlap adjacent strings, so do not infer server URLs from raw bytes.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const output = process.argv[2];
assert(output, 'Pass the Expo export directory.');
const { fileMetadata } = JSON.parse(await readFile(join(output, 'metadata.json'), 'utf8'));
const required = ['여행의 기록', '이 지역에 사진 붙이기', '기록 설정'];
const forbidden = [
  '개발용 방문 추가',
  '개발용 방문 입력',
  '개발 기록',
  '개발 빌드에서는 로컬 HTTP 서버 주소',
  '태블릿 검사 열기',
  '오프라인 방문 시험',
];

for (const platform of ['ios', 'android']) {
  const path = fileMetadata?.[platform]?.bundle;
  assert.match(path ?? '', new RegExp('^_expo/static/js/' + platform + '/[\\w.-]+\\.hbc$'));
  const bytes = await readFile(join(output, path));
  assert.equal(bytes.subarray(0, 8).toString('hex'), 'c61fbc03c103191f', platform + ' Hermes header');
  const contains = (text) => bytes.includes(Buffer.from(text, 'utf16le')) || bytes.includes(text);
  for (const text of required) assert(contains(text), platform + ' missing app text: ' + text);
  for (const text of forbidden) assert(!contains(text), platform + ' contains test UI: ' + text);
  console.log(platform + ' Hermes app text and development controls checked.');
}
