// Agent 模型步的流式（SSE）解析：把三种协议的增量事件拼成完整的文本、推理与工具调用。
//
// 工具调用参数按 index/ID 逐段拼接；解析器只在 flush 时产出结果，中途断流视为失败而不是截断成功。

package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"

	"yingce/backend/internal/eventstream"
	"yingce/backend/internal/model"
)

type providerTextResponseError struct {
	code  string
	cause error
}

func (e providerTextResponseError) Error() string { return e.cause.Error() }
func (e providerTextResponseError) Unwrap() error { return e.cause }

func textCompletionError(reason string, reasoningOnly bool) error {
	switch reason {
	case "length", "max_tokens", "max_output_tokens":
		message := "模型输出达到 Token 上限，结果不完整；请在模型允许范围内提高输出上限或缩小本次任务范围"
		if reasoningOnly {
			message = "模型没有返回内容：思考已耗尽输出额度，尚未生成正文；请关闭或降低思考强度，或在模型允许范围内提高输出上限"
		}
		return providerTextResponseError{code: "text_output_limit", cause: errors.New(message)}
	case "incomplete":
		return providerTextResponseError{code: "text_incomplete_output", cause: errors.New("模型返回的结果不完整，请检查模型配置后重试")}
	}
	return nil
}

func textEmptyOutputError(reasoning bool) error {
	if reasoning {
		return providerTextResponseError{code: "text_reasoning_only", cause: errors.New("模型没有返回内容：仅返回了思考内容，未生成正文；请关闭或降低思考强度后重试")}
	}
	return providerTextResponseError{code: "text_empty_output", cause: errors.New("模型接口没有返回内容，请检查模型配置后重试")}
}

// 校验在 HTTP 响应读完（包括 usage 尾帧）后、记录请求结果前执行。
// 已发生的调用保留 HTTP 状态和用量，不再补写一条误似第二次请求的失败记录。
func withTextResponseValidation(ctx context.Context, wire string, parser *streamingAgentParser, requireText bool) context.Context {
	validate := func(data []byte, mimeType string) error {
		var result map[string]interface{}
		var err error
		if parser != nil && strings.Contains(strings.ToLower(mimeType), "event-stream") {
			parser.flush()
			result, err = parser.result()
		} else {
			var payload map[string]interface{}
			if err = json.Unmarshal(data, &payload); err == nil {
				if wire == thinkingWireGemini {
					// A JSON response is complete without an SSE terminal frame;
					// validate it without emitting a second copy of its text.
					complete := newStreamingAgentParser(wire, nil)
					complete.terminal = true
					complete.err = validateTextPayload(payload)
					if complete.err == nil {
						complete.consumeGeminiTextEvent(payload)
					}
					result, err = complete.result()
				} else {
					result, err = parseAgentToolPayload(payload, wire)
				}
			}
		}
		if err == nil && requireText && strings.TrimSpace(stringField(result, "text")) == "" {
			err = textEmptyOutputError(stringField(result, "reasoning") != "")
		}
		if err != nil {
			var rejected providerPayloadError
			if errors.As(err, &rejected) {
				return err
			}
			var responseError providerTextResponseError
			if !errors.As(err, &responseError) {
				return providerTextResponseError{code: "text_invalid_response", cause: err}
			}
		}
		return err
	}
	return context.WithValue(ctx, providerResponseValidationKey{}, validate)
}

func postStreamingAgent(ctx context.Context, config providerConfig, path string, body map[string]interface{}, protocol string, requireText bool, onDelta func(string), onReasoning ...func(string)) (map[string]interface{}, error) {
	body["stream"] = true
	if protocol == "chat-completion" {
		if err := ensureChatCompletionStreamUsage(body); err != nil {
			return nil, err
		}
	}
	newParser := func() *streamingAgentParser {
		parser := newStreamingAgentRequestParser(protocol, body, onDelta)
		if len(onReasoning) > 0 {
			parser.emitReasoning = onReasoning[0]
		}
		return parser
	}
	parser := newParser()
	data, mimeType, err := postStreamingBinary(withTextResponseValidation(ctx, protocol, parser, requireText), config, path, body, parser.consume)
	if err != nil && protocol == "chat-completion" && streamUsageOptionRejected(err) {
		// 宿主补的 stream_options 被严格 schema 的上游拒收：去掉后重试一次，见 streamUsageOptionRejected。
		delete(body, "stream_options")
		parser = newParser()
		data, mimeType, err = postStreamingBinary(withTextResponseValidation(ctx, protocol, parser, requireText), config, path, body, parser.consume)
	}
	if err != nil {
		return nil, err
	}
	if !strings.Contains(strings.ToLower(mimeType), "event-stream") {
		var payload map[string]interface{}
		if err := json.Unmarshal(data, &payload); err != nil {
			return nil, fmt.Errorf("Agent 接口返回格式无效：%w", err)
		}
		return parseAgentToolPayload(payload, protocol)
	}
	parser.flush()
	return parser.result()
}

type streamingAgentToolCall struct {
	id        string
	itemID    string
	name      string
	arguments string
}

type streamingAgentParser struct {
	protocol      string
	frames        eventstream.Decoder
	text          strings.Builder
	reasoning     strings.Builder
	toolCalls     map[int]*streamingAgentToolCall
	toolCallByID  map[string]int
	completed     map[string]interface{}
	terminal      bool
	finishReason  string
	diagnostic    model.AgentToolStreamDiagnostic
	err           error
	emit          func(string)
	emitReasoning func(string)
	// claudeThinking 按内容块下标收集 Claude thinking / redacted_thinking 原文与签名，供多轮原样回传。
	claudeThinking map[int]map[string]interface{}
}

func newStreamingAgentParser(protocol string, emit func(string)) *streamingAgentParser {
	return &streamingAgentParser{protocol: protocol, toolCalls: map[int]*streamingAgentToolCall{}, toolCallByID: map[string]int{}, emit: emit}
}

func newStreamingAgentRequestParser(protocol string, body map[string]any, emit func(string)) *streamingAgentParser {
	parser := newStreamingAgentParser(protocol, emit)
	for _, field := range []string{"max_completion_tokens", "max_tokens", "max_output_tokens"} {
		if limit := intFromAny(body[field]); limit > 0 {
			parser.diagnostic.MaxOutputTokens = limit
			break
		}
	}
	return parser
}

const agentToolStreamOutputLimit = "output_limit"

type agentToolStreamError struct {
	error
	diagnostic model.AgentToolStreamDiagnostic
}

func (e *agentToolStreamError) Unwrap() error { return e.error }

func (p *streamingAgentParser) streamFailure(failure string, cause error) error {
	diagnostic := p.diagnostic
	diagnostic.Failure = failure
	return &agentToolStreamError{error: cause, diagnostic: diagnostic}
}

func (p *streamingAgentParser) consume(mimeType string, chunk []byte) {
	if p == nil || p.err != nil || !strings.Contains(strings.ToLower(mimeType), "event-stream") || len(chunk) == 0 {
		return
	}
	p.frames.Feed(chunk, p.consumeEvent)
}

func (p *streamingAgentParser) flush() {
	p.frames = eventstream.Decoder{}
}

func (p *streamingAgentParser) consumeEvent(eventName, data string) {
	if p.err != nil {
		return
	}
	raw := strings.TrimSpace(data)
	if raw == "" {
		return
	}
	if raw == "[DONE]" {
		if p.protocol != thinkingWireGemini {
			p.terminal = true
		}
		return
	}
	var payload map[string]interface{}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		p.err = fmt.Errorf("Agent 流式事件解析失败：%w", err)
		return
	}
	if err := validateTextPayload(payload); err != nil {
		p.err = err
		return
	}
	switch p.protocol {
	case "responses":
		p.consumeResponsesEvent(eventName, payload)
	case "claude-api":
		p.consumeClaudeEvent(payload)
	case thinkingWireGemini:
		p.consumeGeminiTextEvent(payload)
	default:
		p.consumeChatCompletionEvent(payload)
	}
}

// Gemini uses candidate finishReason rather than an OpenAI [DONE] marker.
// Usage-only frames may follow the terminal candidate and must keep flowing.
func (p *streamingAgentParser) consumeGeminiTextEvent(payload map[string]interface{}) {
	if feedback, ok := payload["promptFeedback"].(map[string]interface{}); ok {
		if reason := stringField(feedback, "blockReason"); reason != "" && reason != "BLOCK_REASON_UNSPECIFIED" {
			p.err = fmt.Errorf("Gemini 请求被拦截：%s", reason)
			return
		}
	}
	for index, value := range interfaceSlice(payload["candidates"]) {
		candidate, _ := value.(map[string]interface{})
		if intField(candidate, "index", index) != 0 {
			continue
		}
		content, _ := candidate["content"].(map[string]interface{})
		for _, value := range interfaceSlice(content["parts"]) {
			part, _ := value.(map[string]interface{})
			text := stringField(part, "text")
			if thought, _ := part["thought"].(bool); thought {
				p.appendReasoning(text)
			} else {
				p.appendText(text)
			}
		}
		reason := strings.ToLower(stringField(candidate, "finishReason"))
		switch reason {
		case "", "finish_reason_unspecified":
		case "stop", "max_tokens":
			p.terminal, p.finishReason = true, reason
		default:
			p.err = fmt.Errorf("Gemini 文本生成未正常完成：%s", stringField(candidate, "finishReason"))
		}
		break
	}
}

func (p *streamingAgentParser) consumeResponsesEvent(eventName string, payload map[string]interface{}) {
	eventType := firstNonEmpty(strings.TrimSpace(eventName), stringField(payload, "type"))
	switch eventType {
	case "response.output_text.delta", "output_text.delta":
		p.appendText(stringField(payload, "delta"))
	case "response.reasoning.delta", "response.reasoning_text.delta", "response.reasoning_summary_text.delta":
		p.appendReasoning(stringField(payload, "delta"))
	case "response.completed":
		p.terminal = true
		p.completed, _ = payload["response"].(map[string]interface{})
	case "response.incomplete":
		p.terminal = true
		response, _ := payload["response"].(map[string]interface{})
		details, _ := response["incomplete_details"].(map[string]interface{})
		p.finishReason = "incomplete"
		if stringField(details, "reason") == "max_output_tokens" {
			p.finishReason = "max_output_tokens"
		}
	case "response.failed":
		p.terminal = true
		response, _ := payload["response"].(map[string]interface{})
		errorValue, _ := response["error"].(map[string]interface{})
		message := defaultString(stringField(errorValue, "message"), "Responses 上游返回失败")
		p.err = providerPayloadError{raw: message, message: providerPayloadErrorMessage(message)}
	case "response.output_item.added":
		item, _ := payload["item"].(map[string]interface{})
		if stringField(item, "type") == "function_call" {
			index := intField(payload, "output_index", len(p.toolCalls))
			p.setToolCall(index, firstNonEmpty(stringField(item, "call_id"), stringField(item, "id")), stringField(item, "id"), stringField(item, "name"), stringField(item, "arguments"))
		}
	case "response.function_call_arguments.delta":
		index := p.responseToolCallIndex(payload)
		p.toolCall(index).arguments += stringField(payload, "delta")
	case "response.function_call_arguments.done":
		index := p.responseToolCallIndex(payload)
		if arguments := stringField(payload, "arguments"); arguments != "" {
			p.toolCall(index).arguments = arguments
		}
	}
}

func (p *streamingAgentParser) responseToolCallIndex(payload map[string]interface{}) int {
	itemID := firstNonEmpty(stringField(payload, "item_id"), stringField(payload, "call_id"))
	if index, ok := p.toolCallByID[itemID]; ok {
		return index
	}
	return intField(payload, "output_index", len(p.toolCalls))
}

func (p *streamingAgentParser) consumeChatCompletionEvent(payload map[string]interface{}) {
	if usage, _ := payload["usage"].(map[string]interface{}); usage != nil {
		if tokens := intField(usage, "completion_tokens", -1); tokens >= 0 {
			p.diagnostic.CompletionTokens = &tokens
		}
	}
	choices, _ := payload["choices"].([]interface{})
	for _, value := range choices {
		choice, _ := value.(map[string]interface{})
		if reason := stringField(choice, "finish_reason"); reason != "" {
			p.terminal = true
			// Keep a controlled protocol value in task diagnostics. One length-limited
			// choice is enough to make the assembled batch incomplete.
			if p.diagnostic.FinishReason != "length" {
				p.finishReason = reason
				switch reason {
				case "length", "tool_calls", "stop", "function_call", "content_filter":
					p.diagnostic.FinishReason = reason
				default:
					p.diagnostic.FinishReason = "other"
				}
			}
		}
		delta, _ := choice["delta"].(map[string]interface{})
		p.appendText(streamContentText(delta["content"]))
		p.appendReasoning(firstRawString(stringField(delta, "reasoning_content"), stringField(delta, "reasoning"), stringField(delta, "reasoning_text")))
		for fallbackIndex, toolValue := range interfaceSlice(delta["tool_calls"]) {
			tool, _ := toolValue.(map[string]interface{})
			index := intField(tool, "index", fallbackIndex)
			function, _ := tool["function"].(map[string]interface{})
			current := p.toolCall(index)
			if id := stringField(tool, "id"); id != "" {
				current.id = id
				p.toolCallByID[id] = index
			}
			if name := stringField(function, "name"); name != "" {
				current.name += name
			}
			current.arguments += stringField(function, "arguments")
		}
	}
}

func (p *streamingAgentParser) consumeClaudeEvent(payload map[string]interface{}) {
	switch stringField(payload, "type") {
	case "content_block_start":
		block, _ := payload["content_block"].(map[string]interface{})
		index := intField(payload, "index", len(p.toolCalls))
		switch stringField(block, "type") {
		case "text":
			p.appendText(stringField(block, "text"))
		case "thinking":
			thinking := firstRawString(stringField(block, "thinking"), stringField(block, "text"))
			p.appendReasoning(thinking)
			p.claudeThinkingBlock(index, "thinking")["thinking"] = thinking
			if signature := stringField(block, "signature"); signature != "" {
				p.claudeThinkingBlock(index, "thinking")["signature"] = signature
			}
		case "redacted_thinking":
			p.claudeThinkingBlock(index, "redacted_thinking")["data"] = stringField(block, "data")
		case "tool_use":
			arguments := ""
			if input := block["input"]; input != nil {
				if encoded, err := json.Marshal(input); err == nil && string(encoded) != "{}" {
					arguments = string(encoded)
				}
			}
			p.setToolCall(index, stringField(block, "id"), "", stringField(block, "name"), arguments)
		}
	case "content_block_delta":
		delta, _ := payload["delta"].(map[string]interface{})
		index := intField(payload, "index", len(p.toolCalls)-1)
		if stringField(delta, "type") == "text_delta" {
			p.appendText(stringField(delta, "text"))
		}
		if stringField(delta, "type") == "thinking_delta" {
			thinking := firstRawString(stringField(delta, "thinking"), stringField(delta, "text"))
			p.appendReasoning(thinking)
			block := p.claudeThinkingBlock(index, "thinking")
			block["thinking"] = stringField(block, "thinking") + thinking
		}
		if stringField(delta, "type") == "signature_delta" {
			block := p.claudeThinkingBlock(index, "thinking")
			block["signature"] = stringField(block, "signature") + stringField(delta, "signature")
		}
		if stringField(delta, "type") == "input_json_delta" {
			p.toolCall(index).arguments += stringField(delta, "partial_json")
		}
	case "message_delta":
		delta, _ := payload["delta"].(map[string]interface{})
		if stringField(delta, "stop_reason") != "" {
			p.terminal = true
			p.finishReason = stringField(delta, "stop_reason")
		}
	case "message_stop":
		p.terminal = true
	case "error":
		errValue, _ := payload["error"].(map[string]interface{})
		p.err = errors.New(defaultString(stringField(errValue, "message"), "Claude 上游返回失败"))
	}
}

func resultString(value map[string]interface{}, key string) string {
	return stringField(value, key)
}

func (p *streamingAgentParser) claudeThinkingBlock(index int, kind string) map[string]interface{} {
	if p.claudeThinking == nil {
		p.claudeThinking = map[int]map[string]interface{}{}
	}
	block := p.claudeThinking[index]
	if block == nil {
		block = map[string]interface{}{"type": kind}
		p.claudeThinking[index] = block
	}
	return block
}

func (p *streamingAgentParser) claudeThinkingBlocks() []interface{} {
	if len(p.claudeThinking) == 0 {
		return nil
	}
	indices := make([]int, 0, len(p.claudeThinking))
	for index := range p.claudeThinking {
		indices = append(indices, index)
	}
	sort.Ints(indices)
	blocks := make([]interface{}, 0, len(indices))
	for _, index := range indices {
		blocks = append(blocks, p.claudeThinking[index])
	}
	return blocks
}

func (p *streamingAgentParser) appendText(delta string) {
	if delta == "" {
		return
	}
	p.text.WriteString(delta)
	if p.emit != nil {
		p.emit(delta)
	}
}

func (p *streamingAgentParser) appendReasoning(delta string) {
	if delta == "" {
		return
	}
	p.reasoning.WriteString(delta)
	if p.emitReasoning != nil {
		p.emitReasoning(delta)
	}
}

func (p *streamingAgentParser) toolCall(index int) *streamingAgentToolCall {
	if index < 0 {
		index = 0
	}
	if p.toolCalls[index] == nil {
		p.toolCalls[index] = &streamingAgentToolCall{}
	}
	return p.toolCalls[index]
}

func (p *streamingAgentParser) setToolCall(index int, id string, itemID string, name string, arguments string) {
	call := p.toolCall(index)
	call.id, call.itemID, call.name, call.arguments = id, itemID, name, arguments
	if id != "" {
		p.toolCallByID[id] = index
	}
	if itemID != "" {
		p.toolCallByID[itemID] = index
	}
}

func (p *streamingAgentParser) result() (map[string]interface{}, error) {
	if p.err != nil {
		return nil, p.err
	}
	if !p.terminal {
		return nil, p.streamFailure("stream_interrupted", errors.New("上游流式响应提前中断：未收到结束标记"))
	}
	if p.diagnostic.FinishReason == "length" && len(p.toolCalls) > 0 {
		return nil, p.streamFailure(agentToolStreamOutputLimit, agentModelFailure(agentModelFailureArguments, errors.New("上游达到输出长度上限，工具调用批次未完成")))
	}
	if p.completed != nil {
		completed := cloneStringAnyMap(p.completed)
		if p.text.Len() > 0 {
			completed["output_text"] = p.text.String()
		}
		result, err := parseAgentToolPayload(completed, p.protocol)
		if err != nil {
			var responseErr providerTextResponseError
			if p.reasoning.Len() > 0 && errors.As(err, &responseErr) && responseErr.code == "text_empty_output" {
				return nil, textEmptyOutputError(true)
			}
			return nil, err
		}
		if p.text.Len() > 0 {
			result["text"] = p.text.String()
		}
		if p.reasoning.Len() > 0 {
			result["reasoning"] = p.reasoning.String()
		}
		markAgentReasoningWire(result, p.protocol)
		return result, nil
	}
	result := map[string]interface{}{"mode": "text", "text": p.text.String(), "toolCalls": []interface{}{}}
	if p.reasoning.Len() > 0 {
		result["reasoning"] = p.reasoning.String()
	}
	if blocks := p.claudeThinkingBlocks(); len(blocks) > 0 {
		result["reasoningBlocks"] = blocks
	}
	markAgentReasoningWire(result, p.protocol)
	indices := make([]int, 0, len(p.toolCalls))
	for index := range p.toolCalls {
		indices = append(indices, index)
	}
	sort.Ints(indices)
	calls := make([]interface{}, 0, len(indices))
	for _, index := range indices {
		call := p.toolCalls[index]
		if call == nil || strings.TrimSpace(call.id) == "" || strings.TrimSpace(call.name) == "" {
			continue
		}
		arguments := call.arguments
		if strings.TrimSpace(arguments) == "" {
			arguments = "{}"
		}
		var parsed interface{}
		if err := json.Unmarshal([]byte(arguments), &parsed); err != nil {
			return nil, p.streamFailure("invalid_tool_arguments", agentModelFailure(agentModelFailureArguments, fmt.Errorf("Agent 工具参数不是完整 JSON：%w", err)))
		}
		mapped := map[string]interface{}{"id": call.id, "type": "function", "function": map[string]interface{}{"name": call.name, "arguments": arguments}}
		if call.itemID != "" {
			mapped["item_id"] = call.itemID
		}
		calls = append(calls, mapped)
	}
	result["toolCalls"] = calls
	if err := textCompletionError(p.finishReason, p.text.Len() == 0 && len(calls) == 0 && p.reasoning.Len() > 0); err != nil {
		return nil, err
	}
	if p.text.Len() == 0 && len(calls) == 0 {
		return nil, textEmptyOutputError(p.reasoning.Len() > 0)
	}
	return result, nil
}

func intField(value map[string]interface{}, key string, fallback int) int {
	number, ok := value[key].(float64)
	if !ok || math.IsNaN(number) || math.IsInf(number, 0) {
		return fallback
	}
	return int(number)
}

func extractResponseReasoning(payload map[string]interface{}) string {
	var chunks []string
	for _, value := range interfaceSlice(payload["output"]) {
		item, _ := value.(map[string]interface{})
		if stringField(item, "type") != "reasoning" {
			continue
		}
		for _, key := range []string{"summary", "content"} {
			for _, part := range interfaceSlice(item[key]) {
				record, _ := part.(map[string]interface{})
				if text := strings.TrimSpace(stringField(record, "text")); text != "" {
					chunks = append(chunks, text)
				}
			}
		}
	}
	return strings.Join(chunks, "\n")
}

func interfaceSlice(value interface{}) []interface{} {
	items, _ := value.([]interface{})
	return items
}

func cloneStringAnyMap(value map[string]interface{}) map[string]interface{} {
	cloned := make(map[string]interface{}, len(value)+1)
	for key, item := range value {
		cloned[key] = item
	}
	return cloned
}
