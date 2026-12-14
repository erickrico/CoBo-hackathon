import XCTest

/// Local fixtures only: import completion and paid-cover dismissal must leave an interactive catalog.
final class CatalogReturnUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    func testNonDemoImportedCartReturnAfterCancelledQuery() {
        let app = XCUIApplication()
        app.launchArguments = ["-cobo-live-catalog-return-fixture", "-cobo-caja-diagnostics"]
        app.launch()
        let open = app.buttons["fixture.existingQR"]
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        open.tap()
        let next = app.buttons["payment.newCharge"]
        XCTAssertTrue(next.waitForExistence(timeout: 15))
        next.tap()
        XCTAssertTrue(app.staticTexts["tabHeader.title"].waitForExistence(timeout: 10))
        let imported = app.staticTexts["Camisa importada"].firstMatch
        XCTAssertTrue(imported.waitForExistence(timeout: 10), app.debugDescription)
        if !imported.isHittable { app.swipeUp() }
        XCTAssertTrue(imported.isHittable, "the recovered product is rendered, not just retained in the model")
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "live-fixture-cart-return"; shot.lifetime = .keepAlways; add(shot)
    }

    private func launch(_ scenario: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-cobo-demo", "-cobo-scenario", scenario]
        app.launch()
        return app
    }

    private func assertCaja(_ app: XCUIApplication, product: String, screenshot: String) {
        let header = app.staticTexts["tabHeader.title"]
        XCTAssertTrue(header.waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue(app.buttons["Cobro rápido"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.staticTexts[product].firstMatch.waitForExistence(timeout: 10), "catalog products survive return: \(app.debugDescription)")
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = screenshot; shot.lifetime = .keepAlways; add(shot)
        app.buttons["Cobro rápido"].tap()
        XCTAssertTrue(app.buttons["Atrás"].waitForExistence(timeout: 5), "Caja remains navigable")
        app.buttons["Atrás"].tap()
        XCTAssertTrue(header.waitForExistence(timeout: 10))
    }

    func testPaidNewChargeReturnsFromQuickChargeToInteractiveCaja() {
        let app = launch("paid-return")
        let next = app.buttons["payment.newCharge"]
        XCTAssertTrue(next.waitForExistence(timeout: 15))
        next.tap()
        assertCaja(app, product: "Playera básica", screenshot: "paid-return-caja")
    }

    func testPendingSheetCanReopenQRAndReturnAfterDismissal() {
        let app = launch("pending-list")
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'pending.row.'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 15))
        row.tap()
        let back = app.buttons["Atrás"]
        XCTAssertTrue(back.waitForExistence(timeout: 10), app.debugDescription)
        back.tap()
        XCTAssertTrue(row.waitForExistence(timeout: 10), "the pending sheet returns after the QR cover disappears")
        XCTAssertTrue(row.isHittable)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "pending-qr-return"; shot.lifetime = .keepAlways; add(shot)
    }

    func testShopifyImportCompletionReturnsToInteractiveCaja() {
        let app = launch("shopify-import-success")
        let finish = app.buttons["Ir a Caja"]
        XCTAssertTrue(finish.waitForExistence(timeout: 15), app.debugDescription)
        finish.tap()
        assertCaja(app, product: "Playera Raccoon Racing Club", screenshot: "shopify-import-caja")
    }

    func testWooCommerceImportCompletionReturnsToInteractiveCaja() {
        let app = launch("woocommerce-import-success")
        let finish = app.buttons["Ir a Caja"]
        XCTAssertTrue(finish.waitForExistence(timeout: 15), app.debugDescription)
        finish.tap()
        assertCaja(app, product: "Playera de algodón", screenshot: "woocommerce-import-caja")
    }
}

/// Gesture evidence for Cobros pendientes (Paper 8.04 / 8.09) on the DEBUG local demo fixture (no money, no network).
final class PendingSwipeUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-cobo-demo", "-cobo-scenario", "pending-list", "-cobo-preview-share-actions",
                               "-cobo.appearance", "dark"]
        app.launch()
        return app
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name; shot.lifetime = .keepAlways
        add(shot)
    }

    private func rows(_ app: XCUIApplication) -> XCUIElementQuery {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'pending.row.'"))
    }

    private func firstRow(_ app: XCUIApplication) -> XCUIElement {
        let row = rows(app).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 15), "pending row")
        return row
    }

    func testSwipeLeftRevealsCancelAndCopyAndAlertShowsBothChoices() {
        let app = launch()
        let row = firstRow(app)
        let countBefore = rows(app).count

        // Swipe LEFT reveals both actions.
        row.swipeLeft()
        let cancel = app.buttons["Cancelar"], copy = app.buttons["Copiar enlace"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        XCTAssertTrue(copy.exists)
        snap(app, "swipe-actions")

        // Cancelar → native alert with BOTH Mantener and Cancelar cobro visible.
        cancel.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 5))
        XCTAssertTrue(alert.buttons["Mantener"].isHittable)
        XCTAssertTrue(alert.buttons["Cancelar cobro"].isHittable)
        XCTAssertTrue(alert.staticTexts["El enlace dejará de funcionar. Un QR ya guardado aún podría pagarse."].exists)
        snap(app, "cancel-alert")

        // Mantener keeps the charge.
        alert.buttons["Mantener"].tap()
        XCTAssertFalse(alert.waitForExistence(timeout: 1))
        XCTAssertEqual(rows(app).count, countBefore)

        // Copiar enlace → "Enlace copiado".
        firstRow(app).swipeLeft()
        XCTAssertTrue(copy.waitForExistence(timeout: 5))
        copy.tap()
        XCTAssertTrue(app.staticTexts["Enlace copiado"].waitForExistence(timeout: 5))
        snap(app, "link-copied")

        // Cancelar cobro → the row leaves the pending list.
        firstRow(app).swipeLeft()
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        cancel.tap()
        app.alerts.firstMatch.buttons["Cancelar cobro"].tap()
        XCTAssertTrue(app.staticTexts["Cobro cancelado"].waitForExistence(timeout: 5))
        let gone = NSPredicate(format: "count < %d", countBefore)
        expectation(for: gone, evaluatedWith: rows(app))
        waitForExpectations(timeout: 5)
        snap(app, "after-cancel")
    }

    func testFullSwipeNeverCancels() {
        let app = launch()
        let row = firstRow(app)
        let countBefore = rows(app).count
        let start = row.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5))
        let end = row.coordinate(withNormalizedOffset: CGVector(dx: -0.6, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: end)
        XCTAssertTrue(app.buttons["Cancelar"].waitForExistence(timeout: 3), "the drag registered: actions are revealed")
        XCTAssertFalse(app.alerts.firstMatch.waitForExistence(timeout: 1.5), "full swipe never opens or performs a cancel")
        XCTAssertEqual(rows(app).count, countBefore)
        XCTAssertFalse(app.staticTexts["Cobro cancelado"].exists)
        snap(app, "full-swipe-no-cancel")
    }
}
