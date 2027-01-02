# 개발용 한국 경계 팩

자료: [geoBoundaries gbOpen KOR ADM2](https://www.geoboundaries.org/api/current/gbOpen/KOR/ADM2/). 앱에 포함한 도형은 사각형 목업 대신 실제 Polygon / MultiPolygon 지도를 개발·검증하기 위한 자료이다.

| 항목                | 값                                                                                                                                        |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 경계 기준 연도      | 2020                                                                                                                                      |
| 자료 ID             | KOR-ADM2-91817680                                                                                                                         |
| 고정 다운로드       | [Git 9469f09의 GeoJSON](https://github.com/wmgeolab/geoBoundaries/raw/9469f09/releaseData/gbOpen/KOR/ADM2/geoBoundaries-KOR-ADM2.geojson) |
| API 안내 지역 수    | 229                                                                                                                                       |
| 실제 파일의 지역 수 | 228                                                                                                                                       |
| 파일 형식           | EPSG:4326 경위도, GeoJSON Polygon / MultiPolygon                                                                                          |
| 출처 표기           | geoBoundaries / citypopulation.de                                                                                                         |
| 원본 라이선스 안내  | Creative Commons Attribution 3.0                                                                                                          |
| 앱 보관 파일        | korea-adm2.json, korea-adm2.metadata.json                                                                                                 |

수집 비율은 앱에 담긴 228개 경계를 기준으로 계산합니다. 전남 영광군의 경계가 빠져 있어 전남은 21곳으로 표시됩니다. [한글 이름과 시·도](korea-adm2.labels.ts)는 기존 지역 ID로 연결하고, 이름이 겹치는 곳은 ‘서울 강서구’, ‘부산 강서구’처럼 구분합니다. 원본 도형과 저장된 방문의 지역 ID는 바꾸지 않습니다.

시·도 구분은 경계 자료의 연도에 맞췄습니다. 예를 들어 군위군은 [2020년 말 행정구역](https://www.mois.go.kr/frt/bbs/type001/commonSelectBoardArticle.do?bbsId=BBSMSTR_000000000055&nttId=85154)을 기준으로 경북에 포함됩니다. [2023년 대구 편입](https://www.mois.go.kr/frt/bbs/type010/commonSelectBoardArticle.do?bbsId=BBSMSTR_000000000008&nttId=97607) 같은 이후 변경 사항은 최신 경계로 교체할 때 함께 확인해야 합니다.

원본 API 메타데이터와 실제 다운로드 수, 저장 파일 해시는 metadata에 남겼다. geometry 검사에서는 닫힌 ring, 좌표 범위, 고유 ID, hole / MultiPolygon 처리와 강남구 내부 좌표를 확인한다.

지역 ID는 현재 자료의 `shapeID`에 `gb:`를 붙인다. 이 ID가 다음 경계 버전과 동일하다고 가정하지 않는다. 출시용 최신 데이터의 행정 코드, 누락 여부와 사용 조건을 확인하고 기존 ID의 변환표를 마련해야 P1-07을 완료할 수 있다.

### 새 자료를 넣을 때

[경계 검사](../../tests/geometry.test.ts)에서 GeoJSON 원본 해시와 실제 파일의 지역 수를 확인한다. 지역 ID와 원문 이름의 조합이 달라지면 변경된 지역부터 확인한다. 이름만으로 서로 다른 지역을 합치거나 변환표 없이 기존 ID를 교체하지 않는다.

앱은 전국 경계 한 벌을 번들에서 읽고 SQLite에는 지역 ID와 이름, 팩 정보를 둔다. 이전 ID를 모두 유지한 갱신만 허용하며, 중복·누락이나 쓰기 오류가 있으면 변경을 되돌린다. 같은 팩을 다시 열 때는 바뀐 행만 쓴다. 이전 도형 자체는 DB에 없으므로 호환되지 않는 번들로 저장소를 열 수 없을 때는 호환되는 앱 번들이 필요하다. 기존 DB를 지우거나 초기화하지 않는다.

자료를 사용할 때 [원본 출처의 이용 조건](https://www.citypopulation.de/en/help/termsofuse/)과 [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) 표기를 함께 유지한다. 현재 앱 지도와 설정에 출처와 기준 연도를 표시한다.
