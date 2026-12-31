import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { StreamKeys } from "../web/api_bindings.ts"

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "../api_bindings" && context.parentURL?.endsWith("/web/stream/keyboard.ts")) {
            return nextResolve("../api_bindings.ts", context)
        }
        return nextResolve(specifier, context)
    },
})

const { convertToKey } = await import("../web/stream/keyboard.ts")

function keyEvent(code, key) {
    return { code, key }
}

test("convertToKey resolves mapped event.code values first", () => {
    assert.equal(convertToKey(keyEvent("KeyA", "a")), StreamKeys.VK_KEY_A)
    assert.equal(convertToKey(keyEvent("Digit5", "5")), StreamKeys.VK_KEY_5)
    assert.equal(convertToKey(keyEvent("Space", " ")), StreamKeys.VK_SPACE)
    assert.equal(convertToKey(keyEvent("Enter", "Enter")), StreamKeys.VK_RETURN)
})

test("convertToKey falls back to single ASCII chars when event.code is empty or unmapped", () => {
    assert.equal(convertToKey(keyEvent("", "a")), StreamKeys.VK_KEY_A)
    assert.equal(convertToKey(keyEvent("", "Z")), StreamKeys.VK_KEY_Z)
    assert.equal(convertToKey(keyEvent("Unidentified", "0")), StreamKeys.VK_KEY_0)
    assert.equal(convertToKey(keyEvent("Unidentified", "9")), StreamKeys.VK_KEY_9)
    assert.equal(convertToKey(keyEvent("", " ")), StreamKeys.VK_SPACE)
    assert.equal(convertToKey(keyEvent("", "Process")), null)
    assert.equal(convertToKey(keyEvent("", "中")), null)
})
