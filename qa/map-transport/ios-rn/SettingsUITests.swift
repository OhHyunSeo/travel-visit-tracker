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

  func testRecord() throws {
    let app = try launchTrial()
    tap("오프라인 방문 시험", in: app)
    tap("합성 위치로 방문 기록", in: app)
    XCTAssertTrue(app.staticTexts["시험 방문 한 건 저장됨"].waitForExistence(timeout: 15))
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

  func testOffline() throws {
    let app = try launchTrial()
    XCTAssertTrue(app.staticTexts["배경 지도 저장이 완료됐습니다."].waitForExistence(timeout: 15))
    if ProcessInfo.processInfo.environment["TP_SETTINGS_OFFLINE_VISIT"] == "1" {
      tap("오프라인 방문 시험", in: app)
      XCTAssertTrue(app.staticTexts["시험 방문 한 건 저장됨"].waitForExistence(timeout: 15))
      XCTAssertTrue(app.staticTexts["저장된 시험 사진 표시됨"].waitForExistence(timeout: 15))
      tap("지도 설정으로 돌아가기", in: app)
    }
    tap("저장 지도 시험 표시", in: app)
    XCTAssertTrue(app.staticTexts["저장 지도 렌더 완료"].waitForExistence(timeout: 25))
    let screenshot = XCTAttachment(screenshot: app.screenshot())
    screenshot.name = "Saved Map After Offline Restart"
    screenshot.lifetime = .keepAlways
    add(screenshot)
  }
}
