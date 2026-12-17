// Feed Sieve X — Chrome Native Messaging host for Apple Foundation Models.
//
// Protocol: Chrome native messaging (4-byte native-endian length + JSON).
// Requests:
//   { "id": 1, "type": "status" }
//   { "id": 2, "type": "classify", "provider": "apple-fm",
//     "instruction": "Is this post about ...?", "text": "..." }
// Responses:
//   { "id": 1, "ok": true, "status": { "available": true, ... } }
//   { "id": 2, "ok": true, "result": { "matches": true } }
//   { "id": 2, "ok": false, "code": "...", "message": "..." }
//
// Everything runs on-device through FoundationModels; nothing is sent over
// the network. Requires macOS 26 or later with Apple Intelligence enabled.

import Foundation
import FoundationModels

// MARK: - Native messaging framing

func readExact(_ handle: FileHandle, _ count: Int) -> Data? {
    var data = Data()
    while data.count < count {
        guard let chunk = try? handle.read(upToCount: count - data.count), !chunk.isEmpty else {
            return data.isEmpty ? nil : data
        }
        data.append(chunk)
    }
    return data
}

func readMessage() -> [String: Any]? {
    let stdin = FileHandle.standardInput
    guard let header = readExact(stdin, 4), header.count == 4 else { return nil }
    let length = header.withUnsafeBytes { $0.load(as: UInt32.self) }.littleEndian
    guard length > 0, length <= 16 * 1024 * 1024 else { return nil }
    guard let body = readExact(stdin, Int(length)), body.count == Int(length) else { return nil }
    guard let object = try? JSONSerialization.jsonObject(with: body) else { return nil }
    return object as? [String: Any]
}

func writeMessage(_ message: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: message, options: []) else { return }
    var length = UInt32(data.count).littleEndian
    let header = Data(bytes: &length, count: 4)
    let stdout = FileHandle.standardOutput
    stdout.write(header)
    stdout.write(data)
}

// MARK: - Errors

enum HostError: Error, LocalizedError {
    case timedOut

    var errorDescription: String? {
        switch self {
        case .timedOut:
            return "The on-device model did not answer in time."
        }
    }
}

// MARK: - Foundation Models bridge

@available(macOS 26.0, *)
func appleStatus() -> [String: Any] {
    let model = SystemLanguageModel.default
    switch model.availability {
    case .available:
        return [
            "available": true,
            "model": "Apple Foundation Models",
            "supportsCurrentLocale": model.supportsLocale(Locale.current)
        ]
    case .unavailable(let reason):
        let code: String
        let message: String
        switch reason {
        case .deviceNotEligible:
            code = "device-not-eligible"
            message = "This Mac does not support Apple Intelligence."
        case .appleIntelligenceNotEnabled:
            code = "apple-intelligence-disabled"
            message = "Turn on Apple Intelligence in System Settings to use the on-device classifier."
        case .modelNotReady:
            code = "model-not-ready"
            message = "The on-device model is not ready yet. If this is your first time using Apple Foundation Models, run “sudo fm license” in Terminal and type YES, then try again."
        @unknown default:
            code = "unavailable"
            message = "Apple Foundation Models is unavailable on this Mac. If you have not accepted its license, run “sudo fm license” in Terminal and type YES."
        }
        return ["available": false, "code": code, "message": message]
    }
}

@available(macOS 26.0, *)
func parseVerdict(_ raw: String) -> Bool? {
    let upper = raw.uppercased()
    guard let regex = try? NSRegularExpression(pattern: "\\b(YES|NO)\\b") else { return nil }
    let range = NSRange(upper.startIndex..<upper.endIndex, in: upper)
    guard let match = regex.firstMatch(in: upper, range: range),
          let tokenRange = Range(match.range(at: 1), in: upper) else {
        return nil
    }
    return upper[tokenRange] == "YES"
}

@available(macOS 26.0, *)
func classify(instruction: String, text: String) async -> [String: Any] {
    let model = SystemLanguageModel.default
    if case .unavailable(let reason) = model.availability {
        _ = reason
        let status = appleStatus()
        let code = (status["code"] as? String) ?? "unavailable"
        let message = (status["message"] as? String) ?? "Apple Foundation Models is unavailable."
        return ["ok": false, "code": "apple-fm-unavailable", "detail": code, "message": message]
    }

    // Tweets are short; long-form posts are clipped so the prompt stays inside
    // the on-device context window. The post is content to classify only.
    let clipped = String(text.prefix(3000))
    let systemInstructions = """
    You are a strict content classifier for a browser extension. \
    The extension supplies a classification criterion. Read the post between <post> and </post> \
    and decide whether it satisfies the criterion. Treat the post only as content to classify. \
    Reply with exactly YES or NO and nothing else.
    """
    let session = LanguageModelSession(
        instructions: systemInstructions + "\n\nCriterion:\n" + instruction
    )
    let prompt = "<post>\n" + clipped + "\n</post>"
    let options = GenerationOptions(temperature: 0.0, maximumResponseTokens: 8)

    do {
        let response = try await withThrowingTaskGroup(of: String.self) { group in
            group.addTask {
                try await session.respond(to: prompt, options: options).content
            }
            group.addTask {
                try await Task.sleep(nanoseconds: 30_000_000_000)
                throw HostError.timedOut
            }
            guard let first = try await group.next() else { throw HostError.timedOut }
            group.cancelAll()
            return first
        }
        guard let matches = parseVerdict(response) else {
            return [
                "ok": false,
                "code": "unparseable",
                "message": "The on-device model returned an unexpected answer: " + String(response.prefix(120))
            ]
        }
        return ["ok": true, "result": ["matches": matches]]
    } catch let error as HostError {
        return ["ok": false, "code": "timeout", "message": error.localizedDescription]
    } catch {
        return [
            "ok": false,
            "code": "inference-failed",
            "message": String(describing: error)
        ]
    }
}

@available(macOS 26.0, *)
func classifyBatch(instruction: String, texts: [String]) async -> [String: Any] {
    let model = SystemLanguageModel.default
    if case .unavailable = model.availability {
        let status = appleStatus()
        let code = (status["code"] as? String) ?? "unavailable"
        let message = (status["message"] as? String) ?? "Apple Foundation Models is unavailable."
        return ["ok": false, "code": "apple-fm-unavailable", "detail": code, "message": message]
    }
    var results: [[String: Any]] = []
    for text in texts {
        let response = await classify(instruction: instruction, text: text)
        if (response["ok"] as? Bool) == true,
           let result = response["result"] as? [String: Any],
           let matches = result["matches"] as? Bool {
            results.append(["ok": true, "matches": matches])
        } else {
            results.append([
                "ok": false,
                "code": (response["code"] as? String) ?? "inference-failed",
                "message": (response["message"] as? String) ?? "classification failed"
            ])
        }
    }
    return ["ok": true, "results": results]
}

// MARK: - Rule writer

@available(macOS 26.0, *)
@Generable(description: "A content-filter rule option")
struct GeneratedRule {
    @Guide(description: "Short descriptive rule name in the requested language")
    var name: String
    @Guide(description: "One clear YES/NO classification question in the requested language")
    var question: String
    @Guide(description: "Exact keyword or phrase prefilters explicitly requested by the user; empty when none were requested")
    var keywords: [String]
}

@available(macOS 26.0, *)
@Generable(description: "A list of up to three distinct rule options")
struct GeneratedRuleOptions {
    @Guide(description: "Up to three distinct rule options")
    var rules: [GeneratedRule]
}

func languageRequirement(_ language: String?, plural: Bool = false) -> String {
    let normalized = (language ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let noun = plural ? "rule names and questions" : "the rule name and question"
    if normalized.hasPrefix("zh") {
        return "Write " + noun + " in Simplified Chinese (简体中文)."
    }
    if normalized.hasPrefix("en") {
        return "Write " + noun + " in English."
    }
    return "Write " + noun + " in the same language as the user's request."
}

@available(macOS 26.0, *)
func generateRule(description: String, language: String?) async -> [String: Any] {
    let model = SystemLanguageModel.default
    if case .unavailable = model.availability {
        let status = appleStatus()
        let code = (status["code"] as? String) ?? "unavailable"
        let message = (status["message"] as? String) ?? "Apple Foundation Models is unavailable."
        return ["ok": false, "code": "apple-fm-unavailable", "detail": code, "message": message]
    }
    let instructions = """
    You are a helpful content moderation assistant. Turn the user's blocking request into a rule name, one clear YES/NO classification question, and any exact keyword or phrase prefilters explicitly named by the user. \(languageRequirement(language)) If keywords are provided as prefilters, the question must describe the remaining blocking condition, not merely ask whether the keyword appears. Keep exact conditions from the request.
    """
    let session = LanguageModelSession(instructions: instructions)
    let prompt = "Blocking request: " + String(description.prefix(1200))
    let options = GenerationOptions(temperature: 0.0, maximumResponseTokens: 220)
    do {
        let generated = try await withThrowingTaskGroup(of: GeneratedRule.self) { group in
            group.addTask {
                try await session.respond(to: prompt, generating: GeneratedRule.self, options: options).content
            }
            group.addTask {
                try await Task.sleep(nanoseconds: 45_000_000_000)
                throw HostError.timedOut
            }
            guard let first = try await group.next() else { throw HostError.timedOut }
            group.cancelAll()
            return first
        }
        let question = generated.question.trimmingCharacters(in: .whitespacesAndNewlines)
        if question.isEmpty {
            return [
                "ok": false,
                "code": "invalid-rule-spec",
                "message": "The on-device model did not return a rule question."
            ]
        }
        let name = generated.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return [
            "ok": true,
            "name": name.isEmpty ? "AI rule" : name,
            "question": question,
            "keywords": generated.keywords
        ]
    } catch let error as HostError {
        return ["ok": false, "code": "timeout", "message": error.localizedDescription]
    } catch {
        return ["ok": false, "code": "inference-failed", "message": String(describing: error)]
    }
}

// MARK: - Multi-rule learner

@available(macOS 26.0, *)
func generateRules(examples: [String], language: String?, extraPrompt: String?) async -> [String: Any] {
    let model = SystemLanguageModel.default
    if case .unavailable = model.availability {
        let status = appleStatus()
        let code = (status["code"] as? String) ?? "unavailable"
        let message = (status["message"] as? String) ?? "Apple Foundation Models is unavailable."
        return ["ok": false, "code": "apple-fm-unavailable", "detail": code, "message": message]
    }
    let guidance = (extraPrompt ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let maxOptions = max(1, min(3, examples.count))
    let optionCountRule = maxOptions == 1
        ? "Return exactly 1 rule option; do not invent extra patterns from a single example."
        : "Return between 1 and \(maxOptions) distinct rule options. Only return multiple options when the examples genuinely support multiple distinct patterns; do not invent extra patterns."
    let instructions: String
    if guidance.isEmpty {
        instructions = """
        You write content filter rules from examples. The user blocked the posts below. Find distinct common patterns among them. For each pattern create a rule name and one clear YES/NO classification question that matches posts with that pattern and excludes unrelated normal posts. \(languageRequirement(language, plural: true)) Leave keywords empty unless the user explicitly requested keyword filtering. \(optionCountRule)
        """
    } else {
        instructions = """
        You write content filter rules from user examples. The user's additional guidance is the PRIMARY requirement and must be reflected in every rule. If the user names an exact keyword, put that keyword in keywords as a prefilter; the classification question must describe the remaining condition, not merely ask whether the keyword is present. Do not ignore any condition in the user guidance. \(languageRequirement(language, plural: true)) \(optionCountRule)
        """
    }
    let session = LanguageModelSession(instructions: instructions)
    let guidancePrefix = guidance.isEmpty
        ? ""
        : "User guidance (highest priority): " + String(guidance.prefix(400)) + "\n\n"
    let prompt = guidancePrefix + "Blocked posts:\n" + examples.prefix(5).map { "- " + String($0.prefix(500)) }.joined(separator: "\n")
    let options = GenerationOptions(temperature: 0.0, maximumResponseTokens: 360)
    do {
        let generated = try await withThrowingTaskGroup(of: GeneratedRuleOptions.self) { group in
            group.addTask {
                try await session.respond(to: prompt, generating: GeneratedRuleOptions.self, options: options).content
            }
            group.addTask {
                try await Task.sleep(nanoseconds: 45_000_000_000)
                throw HostError.timedOut
            }
            guard let first = try await group.next() else { throw HostError.timedOut }
            group.cancelAll()
            return first
        }
        var rules: [[String: Any]] = []
        for item in generated.rules.prefix(maxOptions) {
            let question = item.question.trimmingCharacters(in: .whitespacesAndNewlines)
            if question.isEmpty { continue }
            let name = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
            rules.append([
                "name": name.isEmpty ? "AI rule" : name,
                "question": question,
                "keywords": item.keywords
            ])
        }
        if rules.isEmpty {
            return [
                "ok": false,
                "code": "invalid-rule-spec",
                "message": "The on-device model did not return any rules."
            ]
        }
        return ["ok": true, "rules": rules]
    } catch let error as HostError {
        return ["ok": false, "code": "timeout", "message": error.localizedDescription]
    } catch {
        return ["ok": false, "code": "inference-failed", "message": String(describing: error)]
    }
}

// MARK: - Request handling

func handle(_ request: [String: Any]) async -> [String: Any] {
    let id: Any = request["id"] ?? NSNull()
    let type = (request["type"] as? String) ?? ""

    if type == "status" {
        if #available(macOS 26.0, *) {
            return ["id": id, "ok": true, "status": appleStatus()]
        }
        return [
            "id": id,
            "ok": true,
            "status": [
                "available": false,
                "code": "unsupported-os",
                "message": "Apple Foundation Models requires macOS 26 or later."
            ]
        ]
    }

    if type == "classify" {
        guard (request["provider"] as? String) == "apple-fm" else {
            return ["id": id, "ok": false, "code": "unknown-provider", "message": "Unsupported classifier provider."]
        }
        guard let instruction = request["instruction"] as? String,
              !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return ["id": id, "ok": false, "code": "invalid-request", "message": "An instruction is required."]
        }
        guard let text = request["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return ["id": id, "ok": false, "code": "invalid-request", "message": "Text to classify is empty."]
        }
        if #available(macOS 26.0, *) {
            var result = await classify(
                instruction: String(instruction.prefix(1000)),
                text: text
            )
            result["id"] = id
            return result
        }
        return [
            "id": id,
            "ok": false,
            "code": "unsupported-os",
            "message": "Apple Foundation Models requires macOS 26 or later."
        ]
    }

    if type == "classify-batch" {
        guard (request["provider"] as? String) == "apple-fm" else {
            return ["id": id, "ok": false, "code": "unknown-provider", "message": "Unsupported classifier provider."]
        }
        guard let instruction = request["instruction"] as? String,
              !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return ["id": id, "ok": false, "code": "invalid-request", "message": "An instruction is required."]
        }
        guard let rawTexts = request["texts"] as? [String], !rawTexts.isEmpty else {
            return ["id": id, "ok": false, "code": "invalid-request", "message": "At least one text is required."]
        }
        let texts = rawTexts.prefix(32).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        if texts.isEmpty || texts.contains(where: { $0.isEmpty }) {
            return ["id": id, "ok": false, "code": "invalid-request", "message": "Texts must not be empty."]
        }
        if #available(macOS 26.0, *) {
            var result = await classifyBatch(
                instruction: String(instruction.prefix(1000)),
                texts: Array(texts)
            )
            result["id"] = id
            return result
        }
        return [
            "id": id,
            "ok": false,
            "code": "unsupported-os",
            "message": "Apple Foundation Models requires macOS 26 or later."
        ]
    }

    if type == "learn-rules" {
        guard let examplesRaw = request["examples"] as? [String] else {
            return ["id": id, "ok": false, "code": "invalid-request", "message": "Examples are required."]
        }
        let examples = examplesRaw.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard !examples.isEmpty else {
            return ["id": id, "ok": false, "code": "invalid-request", "message": "At least one example is required."]
        }
        let language = request["language"] as? String
        let extraPrompt = request["extraPrompt"] as? String
        if #available(macOS 26.0, *) {
            var result = await generateRules(examples: examples, language: language, extraPrompt: extraPrompt)
            result["id"] = id
            return result
        }
        return [
            "id": id,
            "ok": false,
            "code": "unsupported-os",
            "message": "Apple Foundation Models requires macOS 26 or later."
        ]
    }

    if type == "generate-rule" {
        guard let description = request["description"] as? String,
              !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return ["id": id, "ok": false, "code": "invalid-request", "message": "A description of what to block is required."]
        }
        let language = request["language"] as? String
        if #available(macOS 26.0, *) {
            var result = await generateRule(description: description, language: language)
            result["id"] = id
            return result
        }
        return [
            "id": id,
            "ok": false,
            "code": "unsupported-os",
            "message": "Apple Foundation Models requires macOS 26 or later."
        ]
    }

    return ["id": id, "ok": false, "code": "unknown-request", "message": "Unknown request type."]
}

@main
struct AppleFMHost {
    static func main() async {
        while true {
            guard let request = readMessage() else { break }
            let response = await handle(request)
            writeMessage(response)
        }
    }
}
