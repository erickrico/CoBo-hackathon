import XCTest
@testable import CoBo

final class CoBoDitheringTests: XCTestCase {
    func testBackgroundTimeDoesNotAdvanceOrReplayFlow() {
        var clock = CoBoDitheringClock()
        let origin = Date(timeIntervalSince1970: 100)
        clock.setRunning(true, at: origin)
        clock.setRunning(true, at: origin.addingTimeInterval(2))
        XCTAssertEqual(clock.elapsed(at: origin.addingTimeInterval(3)), 3)
        clock.setRunning(false, at: origin.addingTimeInterval(3))
        XCTAssertEqual(clock.elapsed(at: origin.addingTimeInterval(300)), 3)
        clock.setRunning(true, at: origin.addingTimeInterval(300))
        XCTAssertEqual(clock.elapsed(at: origin.addingTimeInterval(302)), 5)
    }

    func testEveryStopConditionDisablesRenderingSchedule() {
        XCTAssertTrue(CoBoDitheringClock.shouldRun(visible: true, active: true, reduceMotion: false, lowPower: false, intensity: 1))
        XCTAssertFalse(CoBoDitheringClock.shouldRun(visible: false, active: true, reduceMotion: false, lowPower: false, intensity: 1))
        XCTAssertFalse(CoBoDitheringClock.shouldRun(visible: true, active: false, reduceMotion: false, lowPower: false, intensity: 1))
        XCTAssertFalse(CoBoDitheringClock.shouldRun(visible: true, active: true, reduceMotion: true, lowPower: false, intensity: 1))
        XCTAssertFalse(CoBoDitheringClock.shouldRun(visible: true, active: true, reduceMotion: false, lowPower: true, intensity: 1))
        XCTAssertFalse(CoBoDitheringClock.shouldRun(visible: true, active: true, reduceMotion: false, lowPower: false, intensity: 0))
    }
}
