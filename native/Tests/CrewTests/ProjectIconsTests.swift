import AppKit
import Foundation
import Testing
@testable import Crew

struct ProjectIconsTests {
    @Test func theTableHasFiveGroupsOfDrawableIcons() {
        #expect(ProjectIcons.groups.map(\.id) == ["General", "Development", "Creative", "People & Communication", "Life & Places"])
        let keys = ProjectIcons.groups.flatMap(\.icons).map(\.key)
        #expect(Set(keys).count == 150)
        #expect(keys.count == 150)
        #expect(keys.first == ProjectIcons.folder)
        for key in keys {
            #expect(NSImage(systemSymbolName: key, accessibilityDescription: nil) != nil, "No symbol named \(key)")
            #expect(ProjectIcons.key(key) == key)
            #expect(NSImage(systemSymbolName: ProjectIcons.symbol(key), accessibilityDescription: nil) != nil)
        }
    }
    @Test func anUnsetOrUnknownIconIsTheFolder() {
        #expect(ProjectIcons.symbol(nil) == "folder")
        #expect(ProjectIcons.symbol("rocket.ship.unknown") == "folder")
        // A real symbol the table does not offer is another app's choice, so it also reads as the folder.
        #expect(ProjectIcons.symbol("paperclip") == "folder")
        #expect(ProjectIcons.filledSymbol(nil) == "folder.fill")
        #expect(ProjectIcons.filledSymbol("function") == "function")
    }
    @Test func searchKeepsTheGroupsWithAMatchingName() {
        #expect(ProjectIcons.matching("").count == 5)
        #expect(ProjectIcons.matching("  ").count == 5)
        let quotes = ProjectIcons.matching("QUOTE")
        #expect(quotes.flatMap(\.icons).map(\.key) == ["quote.opening", "quote.bubble"])
        #expect(quotes.map(\.id) == ["Creative", "People & Communication"])
        #expect(ProjectIcons.matching("jogging").flatMap(\.icons).map(\.key) == ["figure.run"])
        #expect(ProjectIcons.matching("gauge").flatMap(\.icons).map(\.key) == ["gauge.with.needle"])
        #expect(ProjectIcons.matching("zzz").isEmpty)
    }
    @Test func aProjectsIconDecodesAndIsOptional() throws {
        let decoded = try JSONDecoder().decode([String: ProjectSettings].self, from: Data(#"{"/work/app":{"icon":"star","autonomy":true},"/work/other":{}}"#.utf8))
        #expect(decoded["/work/app"] == ProjectSettings(autonomy: true, icon: "star"))
        #expect(decoded["/work/other"]?.icon == nil)
    }
    @Test func pinnedProjectsComeInTheOrderTheyWerePinned() throws {
        let settings = try JSONDecoder().decode([String: ProjectSettings].self, from: Data(#"{"/work/b":{"pinned":1700000000200},"/work/a":{"pinned":1700000000300},"/work/c":{"icon":"star"},"/work/gone":{"pinned":1}}"#.utf8))
        // Later pins come after earlier ones whatever their names, and a pinned project the app does not list is left out.
        #expect(CrewStore.pinned(["/work/a", "/work/b", "/work/c", "/work/d"], settings: settings) == ["/work/b", "/work/a"])
        #expect(CrewStore.pinned(["/work/a"], settings: nil).isEmpty)
    }
}
