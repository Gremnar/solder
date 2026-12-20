// @ts-check
"use strict";
/**
 * MCP stage 1: one call's life (plan B3.5–B3.9). What's recorded about MCP calls lives on the task's first message,
 * and recovery after a stop or a reload goes through one function. Nothing here talks to a server: transports are
 * handed in (none is registered in stage 1).
 *
 * No vscode here: tested under plain node. Nothing here requires store.js or engine.js (the store recovers through it).
 */

/**
 * Where the current task started: the latest message you typed, as the engine's taskStart tells it (a "carry on"
 * belongs to the task before). @param {any} chat
 */
function taskStart(chat) {
  for (let index = chat.messages.length - 1; index >= 0; index--) {
    if (chat.messages[index].role === "user" && !chat.messages[index].meta?.resume) return index;
  }
  return 0;
}

/** The model a chat uses, as the engine's modelOf tells it: its own, unless the organisation enforces one. @param {any} chat @param {any} settings */
function modelOf(chat, settings) {
  return settings.modelLocked ? settings.model : chat.model || settings.model;
}

module.exports = { taskStart, modelOf };
