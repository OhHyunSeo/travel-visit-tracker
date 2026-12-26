import XCTest

final class SettingsUITests: XCTestCase {
  private func launchTrial() throws -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "app.trippainting.rnmapsettingsqa")
    let environment = ProcessInfo.processInfo.environment
    if let mode = environment["TP_SETTINGS_MODE"] {
      app.launchEnvironment["TP_SETTINGS_MODE"] = mode
    } else {
      for key in ["TP_SETTINGS_PORT", "TP_SETTINGS_CERT"] {
        app.launchEnvironment[key] = try XCTUnwrap(environment[key])
      }
    }
    app.launch()
    let settings = app.staticTexts["오프라인 배경 지도"]
    let error = app.staticTexts["redbox-error"]
    let opened = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in settings.exists || error.exists }, object: nil)
    XCTAssertEqual(XCTWaiter.wait(for: [opened], timeout: 25), .completed)
    XCTAssertTrue(settings.exists, error.exists ? error.label : "Settings did not open")
    return app
  }

  private func tap(_ title: String, in app: XCUIApplication) {
    let button = app.buttons[title]
    XCTAssertTrue(button.waitForExistence(timeout: 15), title)
    if !button.isHittable { app.swipeUp() }
    XCTAssertTrue(button.isHittable && button.isEnabled, title)
    button.tap()
  }

  private func capture(_ name: String, in app: XCUIApplication) {
    // MapLibre and the photo loader draw independently of XCTest's UI idle state.
    Thread.sleep(forTimeInterval: 2)
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  private func selectRegion(_ query: String, result: String, in app: XCUIApplication) {
    tap("지역 찾기", in: app)
    let search = app.textFields["지역 이름"]
    XCTAssertTrue(search.waitForExistence(timeout: 10))
    search.tap()
    search.clearAndEnterText(query)
    tap(result, in: app)
  }

  private func verifyProductMap(in app: XCUIApplication) throws {
    tap("제품 지도 탭 열기", in: app)
    XCTAssertTrue(app.staticTexts["여행으로 채우는 지도"].waitForExistence(timeout: 15))
    let count = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "1 / ")).firstMatch
    XCTAssertTrue(count.waitForExistence(timeout: 10), "The product screen did not show one visited region")
    let region = try XCTUnwrap(ProcessInfo.processInfo.environment["TP_SETTINGS_REGION"])
    selectRegion(region, result: "✓ " + region, in: app)
    XCTAssertTrue(app.staticTexts["방문한 지역"].waitForExistence(timeout: 10))
    capture("Product Boundary Before Toggle", in: app)

    tap("저장 지도 보기", in: app)
    XCTAssertTrue(app.buttons["경계 지도만 보기"].waitForExistence(timeout: 10))
    capture("Product Saved Map With Visit", in: app)
    XCTAssertFalse(app.staticTexts["저장 지도를 열지 못했습니다."].exists)

    tap("경계 지도만 보기", in: app)
    XCTAssertTrue(app.buttons["저장 지도 보기"].waitForExistence(timeout: 10))
    capture("Product Boundary After Toggle", in: app)
    tap("사진과 방문 기록 보기", in: app)
    XCTAssertTrue(app.staticTexts["방문 내역 1건"].waitForExistence(timeout: 15))
    XCTAssertTrue(app.images["이 지역의 추억 사진"].waitForExistence(timeout: 10))
    capture("Product Visit Photo", in: app)

    tap("지도로 돌아가기", in: app)
    tap("저장 지도 보기", in: app)
    XCTAssertTrue(app.buttons["경계 지도만 보기"].waitForExistence(timeout: 10))
    let outside = region == "종로구" ? "강남구" : "종로구"
    selectRegion(outside, result: outside, in: app)
    XCTAssertTrue(app.staticTexts["아직 색칠하지 않은 지역"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["저장 지도 보기"].waitForExistence(timeout: 10))
    capture("Product Outside Saved Region", in: app)

    tap("저장 지도 보기", in: app)
    XCTAssertTrue(app.buttons["경계 지도만 보기"].waitForExistence(timeout: 10))
    XCTAssertFalse(app.staticTexts["아직 색칠하지 않은 지역"].exists)
    capture("Product Saved Map After Outside", in: app)
  }

  func testPrepare() throws {
    let app = try launchTrial()
    let region = try XCTUnwrap(ProcessInfo.processInfo.environment["TP_SETTINGS_REGION"])
    tap(region, in: app)
    tap("확대 단계 8", in: app)
    let preview = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "예상 타일 ")).firstMatch
    XCTAssertTrue(preview.waitForExistence(timeout: 10))
    tap("지도 팩 준비하기", in: app)
    XCTAssertTrue(app.buttons["배경 지도 다운로드 시작"].waitForExistence(timeout: 15))
    app.terminate()
  }

  func testDownload() throws {
    let app = try launchTrial()
    tap("배경 지도 다운로드 시작", in: app)
    XCTAssertTrue(app.staticTexts["배경 지도 저장이 완료됐습니다."].waitForExistence(timeout: 30))
    app.terminate()
  }

  func testInterrupted() throws {
    let app = try launchTrial()
    tap("배경 지도 다운로드 시작", in: app)
    if ProcessInfo.processInfo.environment["TP_SETTINGS_TRUNCATE_TILE"] == "1" {
      // MLNOfflinePackError suspends this transfer without waiting for user input.
      XCTAssertTrue(app.buttons["배경 지도 이어받기"].waitForExistence(timeout: 25))
      XCTAssertFalse(app.buttons["배경 지도 다운로드 중지"].exists)
    } else {
      XCTAssertTrue(app.staticTexts["map-download-delayed"].waitForExistence(timeout: 55))
      tap("배경 지도 다운로드 중지", in: app)
    }
    XCTAssertFalse(app.staticTexts["배경 지도 저장이 완료됐습니다."].exists)
    XCTAssertTrue(app.staticTexts["배경 지도 저장이 아직 완료되지 않았습니다."].waitForExistence(timeout: 15))
    XCTAssertFalse(app.staticTexts["배경 지도 다운로드를 시작했습니다."].exists)
    XCTAssertFalse(app.staticTexts["map-download-delayed"].exists)
    app.terminate()
  }

  func testRetry() throws {
    let app = try launchTrial()
    XCTAssertTrue(app.staticTexts["배경 지도 저장이 아직 완료되지 않았습니다."].waitForExistence(timeout: 15))
    let resume = "배경 지도 이어받기"
    tap(app.buttons[resume].exists ? resume : "배경 지도 다운로드 시작", in: app)
    XCTAssertTrue(app.staticTexts["배경 지도 저장이 완료됐습니다."].waitForExistence(timeout: 30))
    XCTAssertFalse(app.staticTexts["map-download-delayed"].exists)
    app.terminate()
  }

  func testRecord() throws {
    let app = try launchTrial()
    tap("오프라인 방문 시험", in: app)
    let visit = app.staticTexts["시험 방문 한 건 저장됨"]
    if ProcessInfo.processInfo.environment["TP_SETTINGS_NATIVE_DWELL"] == "1" {
      tap("실제 시간으로 방문 기록", in: app)
      XCTAssertTrue(app.staticTexts["선택 지역 체류 후보 확인됨"].waitForExistence(timeout: 25))
      XCTAssertFalse(visit.exists, "A visit appeared when only a dwell candidate was expected")
      let error = app.staticTexts["offline-visit-error"]
      let settled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in visit.exists || error.exists }, object: nil)
      XCTAssertEqual(XCTWaiter.wait(for: [settled], timeout: 350), .completed)
      XCTAssertTrue(visit.exists, error.exists ? error.label : "The native visit was not recorded")
    } else {
      tap("합성 위치로 방문 기록", in: app)
      XCTAssertTrue(visit.waitForExistence(timeout: 15))
    }
    tap("시험 사진 첨부", in: app)
    let photo = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
    XCTAssertTrue(photo.waitForExistence(timeout: 15), "The isolated photo picker did not show the synthetic photo")
    let box = photo.frame
    let screen = app.frame
    XCTAssertTrue(!box.isEmpty && screen.contains(box), "The photo tile is outside the picker screen")
    let corner = app.coordinate(withNormalizedOffset: .zero)
    corner.withOffset(CGVector(dx: box.midX - screen.minX, dy: box.midY - screen.minY)).tap()
    XCTAssertTrue(app.staticTexts["저장된 시험 사진 표시됨"].waitForExistence(timeout: 15))
    app.terminate()
  }

  func testLocation() throws {
    let app = try launchTrial()
    tap("오프라인 방문 시험", in: app)
    XCTAssertTrue(app.staticTexts["저장된 시험 사진 표시됨"].waitForExistence(timeout: 15))
    tap("시뮬레이터 위치 받기", in: app)
    let received = app.staticTexts["제품 위치 수집 확인됨"]
    let error = app.staticTexts["offline-visit-error"]
    let settled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in received.exists || error.exists }, object: nil)
    XCTAssertEqual(XCTWaiter.wait(for: [settled], timeout: 30), .completed)
    XCTAssertTrue(received.exists, error.exists ? error.label : "The real foreground collector did not report a candidate")
    app.terminate()
  }

  func testOffline() throws {
    let app = try launchTrial()
    XCTAssertTrue(app.staticTexts["배경 지도 저장이 완료됐습니다."].waitForExistence(timeout: 15))
    if ProcessInfo.processInfo.environment["TP_SETTINGS_OFFLINE_VISIT"] == "1" {
      tap("오프라인 방문 시험", in: app)
      XCTAssertTrue(app.staticTexts["시험 방문 한 건 저장됨"].waitForExistence(timeout: 15))
      XCTAssertTrue(app.staticTexts["저장된 시험 사진 표시됨"].waitForExistence(timeout: 15))
      tap("지도 설정으로 돌아가기", in: app)
    }
    if ProcessInfo.processInfo.environment["TP_SETTINGS_PRODUCT_MAP"] == "1" {
      try verifyProductMap(in: app)
      return
    }
    tap("저장 지도 시험 표시", in: app)
    XCTAssertTrue(app.staticTexts["저장 지도 렌더 완료"].waitForExistence(timeout: 25))
    let screenshot = XCTAttachment(screenshot: app.screenshot())
    screenshot.name = "Saved Map After Offline Restart"
    screenshot.lifetime = .keepAlways
    add(screenshot)
    tap("지도 설정으로 돌아가기", in: app)
    XCTAssertTrue(app.buttons["오프라인 방문 시험"].waitForExistence(timeout: 10))
  }
}

private extension XCUIElement {
  func clearAndEnterText(_ text: String) {
    if let previous = value as? String, previous != placeholderValue, !previous.isEmpty {
      typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: previous.count))
    }
    typeText(text)
  }
}
