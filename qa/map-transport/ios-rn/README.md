# React Native에서 지도 요청 확인하기

작은 React Native 앱에서 실제 MapLibre 지도를 엽니다. 시작할 때 시험용 HTTPS 전송을 먼저 설정하고 MapLibre RN의 URL 변경 기능을 연결합니다. JavaScript는 첫 스타일 주소를 바꿉니다. 타일을 받은 뒤 지도 렌더 이벤트가 오면 빈 스타일을 한 번 더 요청합니다. 서버에서 바뀐 스타일, 타일 한 장, 빈 스타일 순서가 맞고 앱의 요청 장부와도 일치해야 통과입니다.

기본 시험 `local-empty`는 제품 Expo 플러그인으로 등록한 Swift 코드와 번들의 빈 스타일 파일을 사용합니다. `--initial-style local-missing`은 같은 Swift 코드에 파일이 없는 시험 경로를 넘깁니다. 두 모드 모두 추가 외부 요청 없이 합성 HTTPS 세 건이 완료돼야 합니다. `--initial-style sdk-default`는 SDK 기본 스타일과 일치한 추가 요청 한 건이 전송 전에 차단되는지 확인하는 대조 시험입니다.

`--case pack-recovery`는 먼저 Expo SQLite에 저장 작업을 기록합니다. 네이티브 전송에 승인 전의 스타일 요청과 허용 범위 밖 요청을 한 번씩 넣습니다. 두 요청이 연결 전에 거절되고 장부가 비어 있어야 MapLibre에 팩 생성을 요청합니다. 승인 후에는 합성 서버의 스타일 하나와 타일 하나만 허용합니다. 전송 장부는 요청 2건, 타일 1개, 예약 512바이트로 제한합니다.

SDK가 반환한 팩 ID를 저장하지 않은 채 공통 복구를 호출합니다. 최신 SDK 목록에서 찾은 ID가 SQLite에 저장되고 완료 상태가 서버와 장부에 맞아야 통과합니다. 시뮬레이터에서는 이어서 서버를 끄고 새 앱 프로세스로 같은 팩을 확인합니다. 이때 요청을 닫은 상태로 유지하고 새 전송이나 예약이 없어야 합니다. 이 경로는 합성 서버를 쓰는 시험 앱에서 실행합니다.

MapLibre 6.31의 기본 스타일은 `maplibre://maps/style` 별칭입니다. SDK가 HTTP 요청으로 바꾸는 설정까지 대조해 기본 스타일 요청을 식별합니다. [지도 뷰 초기화](https://github.com/maplibre/maplibre-native/blob/ios-v6.31.0/platform/ios/src/MLNMapView.mm#L474), [기본 서버 설정](https://github.com/maplibre/maplibre-native/blob/ios-v6.31.0/src/mln/util/tile_server_options.cpp#L195)

## Mac에서 실행

기존 여행색칠 개발 환경의 Node 24.21.0, Ruby의 `xcodeproj`, 생성된 iOS Pods·코드와 이미 받은 MapLibre 패키지를 사용합니다. iPhone 17 / iOS 26.2 시뮬레이터 런타임이 필요합니다. 두 명령은 저장소 루트에서 실행합니다.

```sh
bash qa/map-transport/ios-rn/build-simulator.sh my-run
python3 -B qa/map-transport/ios-rn/run-simulator.py \
  qa/map-transport/ios-rn/.build/my-run/DerivedData/Build/Products/Debug-iphonesimulator/TripPainting.app \
  docs/test-results/my-rn-map-run
```

다른 Ruby 설치를 사용한다면 첫 명령에 `TP_RN_RUBY`와 해당 설치의 `GEM_HOME`을 지정할 수 있습니다. 각 실행은 새 이름을 사용하세요. 빌드는 분리된 폴더와 `app.trippainting.rnmapqa` 식별자를 씁니다. 실행 도구는 전용 시뮬레이터를 만들어 127.0.0.1 합성 서버로 요청을 보낸 뒤 자신이 만든 시뮬레이터와 서버를 정리합니다. 보관하는 인증서는 공개 부분입니다.

기본 실행은 React Native 초기화, URL 변환, 렌더 이벤트와 시험용 HTTPS 경로를 확인합니다. 실제 공급원, 여행색칠 제품 앱과 HTTP/2는 별도 검사입니다.

같은 시뮬레이터 도구에 `--case pack-recovery`를 붙여 합성 지도 팩을 저장하고 복구를 확인할 수 있습니다.

## 설정에서 고른 지도를 오프라인으로 다시 열기

이 시험은 여행색칠의 지도 설정 컴포넌트와 준비·저장 코드를 사용합니다. 별도 앱의 설정에서 합성 지역을 선택하고 팩을 준비한 뒤 다운로드합니다. 서버를 끄고 새 앱 프로세스로 열어 실제 지도 렌더와 저장 기록을 확인합니다. 시험 목록과 Mac 안의 합성 HTTPS 서버를 사용합니다. iPhone 17 시뮬레이터, Xcode UI 검사 도구와 Python Pillow가 필요합니다.

```sh
bash qa/map-transport/ios-rn/build-simulator.sh map-settings-run \
  --settings-catalog "$PWD/qa/map-transport/ios-rn/settings-catalog.fixture.json"
python3 -B qa/map-transport/ios-rn/run-settings-simulator.py \
  qa/map-transport/ios-rn/.build/map-settings-run Sokcho-si \
  docs/test-results/map-settings-run
```

검사 도구가 새 시뮬레이터를 만들고 종료 후 정리합니다. 준비 단계의 요청 0건, 다운로드 요청 5건, 다시 열었을 때 같은 팩·타일·장부와 합성 타일 색을 확인합니다. 결과 폴더에 UI 검사 로그와 스크린샷, SQLite 대조를 남깁니다.

### 타일 저장이 멈춘 뒤 이어받기

위 속초 명령에 다음 옵션 중 하나를 덧붙입니다. 결과 폴더는 실행마다 새 경로를 씁니다. 시험 앱이 종료된 동안 전용 시뮬레이터의 빈 팩에만 오류를 설정합니다.

- `--storage-retry`는 타일을 팩에 연결하는 쓰기를 중단합니다.
- `--storage-full-retry`는 [SQLite 자동 번호의 한계](https://www.sqlite.org/autoinc.html)를 이용합니다. 시험 테이블에 마지막 번호 한 건을 넣고 타일 연결 시 다음 번호를 요청해 `SQLITE_FULL`을 일으킵니다. 기기 여유 공간은 소진하지 않습니다.

처음에는 요청 5건을 보냈어도 타일은 0장이어야 합니다. 지연 안내를 보고 다운로드를 중지한 뒤 오류를 해제합니다. 이어받기에서 기존 스타일과 아이콘 자료 연결 5개는 유지하고 타일 1장만 다시 받아야 합니다. 서버를 끄고 다시 열었을 때 지도 색과 팩, 누적 예약 24,576바이트가 그대로인지 확인합니다.

### 다운로드 중 연결이 끊겼을 때

같은 빌드에 `--network-retry`를 사용하면 Mac 내부 시험 서버가 타일 응답의 길이를 알린 뒤 본문을 절반만 보내고 연결을 닫습니다. 앱이 전송을 자동으로 멈추고 이전 시작 문구 없이 이어받기 버튼을 표시해야 합니다. 이어받기를 누르면 완전한 응답을 한 번만 받아야 합니다. 끊긴 횟수는 서버에서 세며, 모든 시도가 장부에 포함됐는지 확인합니다. 실제 Wi-Fi 설정은 바꾸지 않습니다.

### 다른 지역의 저장 지도 확인하기

기본 시험 지역은 속초입니다. 다른 지역은 기본 시험 목록을 로컬에 복사해 `regions[0].regionId`를 번들 행정경계 ID로 바꿉니다. 아래 예시는 세종시의 공개 경계를 사용합니다.

```sh
jq '.regions[0].regionId = "gb:91817680B40148089014896"' \
  qa/map-transport/ios-rn/settings-catalog.fixture.json > /tmp/sejong-map-catalog.json
```

빌드의 `--settings-catalog`에 이 파일을 지정하고 시뮬레이터 실행 명령에는 지역 이름 `Sejong-si`를 넣습니다. 기본 스타일은 확대 단계 8에서 경계 범위를 덮는 타일을 만들고, 시뮬레이터는 지역 안에 만든 합성 경로를 사용합니다. 속초 한글·아이콘 전용 스타일은 기존 위치를 사용합니다. iPhone에서 USB 결과를 읽는 경우 `capture-settings-device.py --catalog`에도 빌드에 사용한 목록을 전달합니다.

### 시험 앱 안에서 서버 열기

한글·아이콘 시험은 위 Mac 서버 명령에서 새 빌드·결과 폴더 이름과 `settings-symbols.fixture.json`을 사용합니다. 시험 스타일은 속초시 중앙에 ‘가’와 노란 사각형 하나를 표시합니다. 엔진이 요청한 글꼴 범위와 스프라이트가 같은 팩에 저장됐는지 대조하고, 서버를 끈 뒤 새 프로세스에서 두 표시의 화면 픽셀을 검사합니다. 이 버전의 SDK는 ‘가’가 속한 범위를 기기의 로컬 글꼴로 처리할 수 있어 글꼴 파일 저장과 한글 표시를 각각 확인합니다.

같은 시뮬레이터용 빌드에서 새 결과 폴더를 지정하고 실행 명령에 `--offline-visit --product-map`을 붙이면 제품 지도 탭과 지역 상세도 확인합니다. 합성 방문에 시스템 선택기로 사진을 붙인 뒤 앱을 다시 열고, 경계 지도와 저장 지도를 전환해 방문 색 위의 글자·아이콘과 사진을 대조합니다.

기본 시험 목록으로 빌드할 때 명령 끝에 `--embedded-settings`를 붙이면 시험 앱이 자체 로컬 서버를 포함합니다. 실행 도구에는 `--embedded`를 붙입니다. 화면과 판정 기준은 앞 시험과 같습니다. 서버는 앱의 127.0.0.1에서만 열리고, 인증서는 시험 프로세스에만 적용됩니다. 오프라인 단계에서는 서버를 열지 않은 새 프로세스로 지도를 다시 봅니다.

별도 iPhone 빌드도 같은 방식을 씁니다. 케이블로 연결된 기기가 준비되면 아래의 시험 전용 앱을 서명해 사용합니다.

```sh
APPLE_TEAM_ID="$QA_TEAM" bash qa/map-transport/ios-rn/build-ios.sh iphoneos map-settings-device \
  --settings-catalog "$PWD/qa/map-transport/ios-rn/settings-catalog.fixture.json" --embedded-settings
```

기기에서 실행할 때 앱 식별자는 `app.trippainting.rnmapdevicesettingsqa`입니다. `devicectl device process launch`의 `--environment-variables`에 `{"TP_SETTINGS_MODE":"embedded-online"}`을 넘겨 화면의 준비·다운로드를 검사합니다. 종료 후 `embedded-offline`으로 앱을 다시 열어 같은 팩이 표시되는지 확인합니다. 시험용 인증서는 빌드마다 만들며 유효 기간은 하루입니다. 원본 인증서 키와 시험 앱의 저장 기록은 로컬에만 둡니다.

준비 직후 `capture-settings-device.py prepare`로 저장 상태를 읽습니다. 같은 앱 프로세스에서 다운로드를 마치면 `download`에 앞 단계 JSON을 `--baseline`으로 넘깁니다. `embedded-offline`으로 다시 연 뒤 같은 방식으로 `offline`에 다운로드 JSON을 넘기면 같은 팩, 타일, 장부와 서버 기록을 대조합니다. 매 단계에 실제 iPhone의 `--device`, 앱 프로세스 `--pid`, 새 결과 파일 경로가 필요합니다. 지도 화면에 타일이 보이는지는 기기에서 함께 확인합니다.

### 오프라인에서 방문과 사진 함께 확인하기

실제 iPhone에서는 별도 시험 앱으로 `prepare`와 `download`를 먼저 캡처합니다. 방문·사진·백업 대기가 비어 있는지 이때 확인합니다. USB를 유지하고 비행기 모드에서 Wi-Fi까지 끈 뒤, 새 프로세스로 `embedded-offline` 모드를 엽니다.

이전 시험이 남아 있으면 사용자의 동의를 받아 앱 안에서 보관할 수 있습니다. 업데이트 전 파일 목록·크기를 기록하고, 첫 `embedded-online` 실행 때만 `TP_SETTINGS_ARCHIVE_ID`에 새 대문자 UUID를 넣습니다. 앱이 DB를 열기 전에 지도 캐시, 방문 DB, 사진과 시험 장부를 `Documents/settings-archives/<UUID>/`로 옮깁니다. 이동 전후를 대조하세요. 중간에 끊겨 `.moving` 폴더가 남으면 같은 UUID로 마저 옮깁니다. 완료한 UUID를 다시 쓰면 실행이 중단됩니다.

**실제 위치**를 확인할 때는 현재 지역으로 빌드한 앱에서 ‘오프라인 방문 시험’ → ‘현재 위치로 5분 방문 기록’을 누릅니다. 앱 사용 중 정확한 위치를 허용하고 화면을 유지합니다. 방문이 저장되면 시스템 선택기로 사진을 붙이고 ‘저장된 시험 사진 표시됨’을 확인합니다. `record`와 `reopen`에 모두 `--native-dwell`을 지정하세요. 이 옵션은 방문 시각과 위치 수집 결과를 대조하며, iPhone에서 계산한 파일 크기와 SHA-256만 읽어 사진을 비교합니다. 재실행 뒤에도 ‘오프라인 방문 시험’에서 사진을 다시 열어야 새 프로세스의 해시가 기록됩니다. 이어 ‘지도 설정으로 돌아가기’ → ‘제품 지도 탭 열기’에서 방문 지역의 경계와 저장 지도, 사진을 확인합니다.

실기기에서는 첫 위치 수신이 늦거나 체류가 다시 시작될 수 있습니다. 유효한 체류 후보가 생기면 해당 후보 시각부터 5분과 확인 여유 45초를 줍니다. 전체 시험은 버튼을 누른 뒤 최대 8분 45초입니다. 기록 시작 전의 위치가 체류에 포함되면 검사가 실패합니다.

**합성 위치**를 확인할 때는 ‘합성 위치로 방문 기록’을 누르고 시스템 사진 선택기에서 준비한 시험 사진 한 장을 첨부합니다. 시험용 이미지는 32×24픽셀의 단색 RGB(24, 188, 91) PNG입니다.

`capture-settings-device.py record`에는 다운로드 결과를, 앱을 종료하고 같은 모드로 다시 연 다음 `reopen`에는 직전 `record` 결과를 `--baseline`으로 전달합니다. 사진 비교에는 Mac의 Pillow가 필요합니다. 도구는 별도 앱에서 DB가 가리키는 시험 첨부본 하나를 읽어 방문 연결, 파일 해시, 백업 대기 두 건과 지도 팩·장부를 비교합니다. 기기의 비행기 모드와 실제 지도·사진 표시는 화면에서 확인해 함께 기록합니다. 이 흐름은 합성 위치를 재생하므로 실제 GPS 체류 수집은 별도 검사입니다.

앱 내부 서버를 담은 시뮬레이터 빌드에 `--embedded --offline-visit`을 지정합니다. 지도 저장 뒤 서버 없이 다시 열고, 속초시의 합성 위치와 시간을 재생해 5분에 방문 하나가 생기는지 확인합니다. 전용 시뮬레이터에 사진 한 장을 넣고 iOS 사진 선택 화면에서 첨부합니다. 다시 열었을 때 같은 지도 팩, 방문, 사진 파일과 대기 중인 백업 기록을 대조합니다. 실제 GPS 수집과 비행기 모드는 기기에서 별도로 검증합니다.

```sh
python3 -B qa/map-transport/ios-rn/run-settings-simulator.py \
  qa/map-transport/ios-rn/.build/map-settings-embedded Sokcho-si \
  docs/test-results/map-settings-offline-visit --embedded --offline-visit
```

같은 명령에 `--product-map`을 더하면 앱을 다시 연 뒤 실제 지도 탭과 지역 상세 화면을 검사합니다. 저장된 기록을 읽어 속초시를 고르고 경계 지도, 저장 지도, 경계 지도 순으로 전환합니다. 타일과 방문 지역 색, 지역 상세의 사진을 비교합니다. 이어 저장 범위 밖인 종로구를 골랐을 때 경계 지도가 나오고, 저장 지도 버튼으로 돌아갈 수 있는지 확인합니다. 시험 앱은 계정 로그인과 자동 수집을 시작하지 않습니다.

`--location-watch`를 더하면 앱 내부 서버를 닫은 뒤 전용 시뮬레이터에만 짧은 위치 경로를 넣습니다. 제품의 화면 켜짐 수집 경로가 속초시 체류 후보를 만드는지 확인한 뒤 수집을 끕니다. 앞서 저장한 방문·사진과 지도에 변경이 없어야 합니다. 이 짧은 검사는 실제 iPhone의 GPS나 5분 체류 시험과 구분합니다.

`--native-dwell`을 더하면 앞당긴 시각을 넣는 기록 시험 대신 제품 수집기로 실제 5분 동안 시뮬레이터 위치를 받습니다. 후보가 처음 나타났을 때는 방문이 없고, 5분 뒤에 생긴 방문에는 시스템 사진 선택 화면으로 시험 사진 한 장을 붙입니다. 실제 기기의 GPS와 비행기 모드는 따로 확인합니다.

## iPhone 실기기에서 확인

같은 소스를 개발용으로 서명합니다. 기존 여행색칠과 다른 앱 식별자를 씁니다. 시험 앱을 연결한 iPhone에 설치한 뒤, Mac과 iPhone을 같은 네트워크에 연결하고 iPhone의 잠금을 해제합니다.

```sh
APPLE_TEAM_ID="$QA_TEAM" bash qa/map-transport/ios-rn/build-ios.sh iphoneos my-device-run
python3 -B qa/map-transport/ios-rn/capture-device.py \
  --device "$QA_DEVICE" --origin "$QA_ORIGIN" --certificate "$QA_LEAF_DER" \
  docs/test-results/my-rn-device-run
```

`QA_ORIGIN`은 새 [합성 서버](../fixture/sdk-server.mjs)를 실행해 얻은 Mac의 사설 HTTPS 주소입니다. 서버에 그 주소를 SAN으로 넣은 새 시험 인증서를 쓰고 공개 DER만 검사에 넘깁니다. capture 도구는 별도 시험 앱만 실행하고, 한 번의 실행에서 얻은 앱 장부와 서버 기록을 대조합니다. 개발자 신뢰와 로컬 네트워크 허용이 필요한 경우 iPhone 설정에서 시험 앱에만 적용하세요. 시험이 끝나면 서버를 종료합니다. 같은 시험 앱을 다시 쓸 때는 설치를 유지할 수 있습니다.

실기기 팩 복구가 통과하면 같은 설치를 유지한 채 서버를 종료합니다. 원래 주소와 공개 인증서를 넘겨 `--case pack-reopen --baseline <복구-기록-폴더>`를 실행합니다. 새 앱 프로세스에서 같은 팩 ID와 완료 상태를 읽고, 양쪽 서버 확인과 앱 장부에서 새 요청이 없어야 통과합니다.
