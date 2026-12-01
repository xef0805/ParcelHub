import XCTest

final class TaobaoLoginUITests: XCTestCase {
    @MainActor
    func testRecoveryMenuWorksBeforeLoginIsRecognized() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = [
            "--test-taobao-login-form",
            "-parcelhub.language.v1", "zh-Hans",
            "-parcelhub.auto-sync.v1", "NO",
            "-parcelhub.clipboard-detection.v1", "NO",
        ]
        app.launch()

        let myTab = app.tabBars.buttons["我的"].firstMatch
        XCTAssertTrue(myTab.waitForExistence(timeout: 20))
        myTab.tap()
        app.buttons["设置"].firstMatch.tap()
        app.buttons["settingsTaobao"].firstMatch.tap()

        let account = app.webViews.textFields["测试账号"].firstMatch
        XCTAssertTrue(account.waitForExistence(timeout: 15))
        account.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        account.typeText("test-account")

        let menu = app.buttons["taobaoWebMenu"].firstMatch
        XCTAssertTrue(menu.exists)
        menu.tap()
        let restore = app.buttons["恢复登录页显示"].firstMatch
        XCTAssertTrue(restore.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["重新打开登录页"].firstMatch.exists)
        XCTAssertTrue(app.buttons["复制登录页诊断"].firstMatch.exists)
        restore.tap()
        XCTAssertEqual(account.value as? String, "test-account")

        let password = app.webViews.secureTextFields["测试密码"].firstMatch
        XCTAssertTrue(password.isHittable)
        password.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        password.typeText("246810")
        XCTAssertEqual((password.value as? String)?.count, 6)

        menu.tap()
        app.buttons["复制登录页诊断"].firstMatch.tap()
        XCTAssertTrue(app.alerts["诊断已复制"].firstMatch.waitForExistence(timeout: 5))
    }
}
