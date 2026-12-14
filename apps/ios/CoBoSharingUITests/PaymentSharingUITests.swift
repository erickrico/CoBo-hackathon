import XCTest

final class PaymentSharingUITests: XCTestCase {
    func testCopyReturnAndNativeShareKeepExistingCharge() {
        let app = XCUIApplication(); app.launch()
        let entry = app.buttons["payment.linkPreview"]
        XCTAssertTrue(entry.waitForExistence(timeout: 10)); entry.tap()
        XCTAssertTrue(app.buttons["payment.copyLink"].waitForExistence(timeout: 10))
        let ready = XCTAttachment(screenshot: app.screenshot()); ready.name = "server-link-sheet-fixture"
        ready.lifetime = .keepAlways; add(ready)
        app.buttons["payment.copyLink"].tap()
        XCTAssertTrue(app.buttons["Enlace copiado"].exists)
        app.buttons["payment.returnFromShare"].tap()
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        entry.tap()
        XCTAssertTrue(app.buttons["payment.shareLink"].waitForExistence(timeout: 5))
        app.buttons["payment.shareLink"].tap()
        XCTAssertTrue(app.otherElements["ActivityListView"].waitForExistence(timeout: 5))
        let shot = XCTAttachment(screenshot: app.screenshot()); shot.name = "real-sheet-native-share-fixture"
        shot.lifetime = .keepAlways; add(shot)
        app.otherElements["ActivityListView"].swipeDown()
        XCTAssertTrue(app.buttons["payment.returnFromShare"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["payment.copyLink"].exists)
    }

    func testAuthErrorNeverOffersCopyOrShare() {
        let app = XCUIApplication(); app.launchArguments = ["share-auth"]; app.launch()
        XCTAssertTrue(app.buttons["payment.linkPreview"].waitForExistence(timeout: 10))
        app.buttons["payment.linkPreview"].tap()
        XCTAssertTrue(app.staticTexts["payment.shareError"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["payment.copyLink"].exists)
        XCTAssertFalse(app.buttons["payment.shareLink"].exists)
        XCTAssertFalse(app.buttons["payment.retryShare"].exists)
        app.buttons["payment.returnFromShare"].tap()
        XCTAssertTrue(app.buttons["payment.linkPreview"].waitForExistence(timeout: 5))
    }

    func testRetryLoadsServerLink() {
        let app = XCUIApplication(); app.launchArguments = ["share-retry"]; app.launch()
        XCTAssertTrue(app.buttons["payment.linkPreview"].waitForExistence(timeout: 10))
        app.buttons["payment.linkPreview"].tap()
        XCTAssertTrue(app.buttons["payment.retryShare"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["payment.copyLink"].exists)
        app.buttons["payment.retryShare"].tap()
        XCTAssertTrue(app.buttons["payment.copyLink"].waitForExistence(timeout: 5))
    }

    func testExpiryDisposesSheet() {
        let app = XCUIApplication(); app.launchArguments = ["share-expiry"]; app.launch()
        XCTAssertTrue(app.buttons["payment.linkPreview"].waitForExistence(timeout: 10))
        app.buttons["payment.linkPreview"].tap()
        XCTAssertTrue(app.buttons["payment.copyLink"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["payment.returnFromShare"].waitForNonExistence(timeout: 8))
    }

    func testPaidDisposesSheet() {
        let app = XCUIApplication(); app.launchArguments = ["share-paid"]; app.launch()
        XCTAssertTrue(app.buttons["payment.linkPreview"].waitForExistence(timeout: 10))
        app.buttons["payment.linkPreview"].tap()
        XCTAssertTrue(app.buttons["payment.copyLink"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["payment.returnFromShare"].waitForNonExistence(timeout: 10))
        XCTAssertFalse(app.buttons["payment.linkPreview"].exists)
    }
}
