package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func ecommerceTextStage(stage string) bool {
	return stage == "planning" || stage == "product-understanding" || stage == "creative-directions"
}

func ecommerceManagedTextInput(input canvasGenerationInput) bool {
	return input.Mode == "text" && input.AgentRequests == nil && metadataString(input.Metadata, "source") == "ecommerce-agent" && ecommerceTextStage(metadataString(input.Metadata, "stage")) && len(ecommerceCandidateSnapshot(input.Metadata)) > 0
}

func (s *Service) ecommerceManagedTask(task *model.Task) (bool, error) {
	if task == nil || task.Type != "canvas_text" {
		return false, nil
	}
	raw, err := s.decryptTaskInputJSON(task.InputJSON)
	if err != nil {
		return false, err
	}
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(raw), &input); err != nil {
		return false, err
	}
	return ecommerceManagedTextInput(input), nil
}

// Each remaining candidate gets a share of the parent's remaining budget.
// A provider timeout must not consume the context used to dispatch its backup.
func ecommerceAttemptContext(ctx context.Context, limit time.Duration, remaining int) (context.Context, context.CancelFunc) {
	if limit <= 0 {
		limit = 60 * time.Second
	}
	if deadline, ok := ctx.Deadline(); ok {
		budget := time.Until(deadline) / time.Duration(max(remaining, 1))
		if budget < limit {
			limit = budget
		}
	}
	return context.WithTimeout(ctx, limit)
}

type ecommerceTextSelection struct {
	Input   canvasGenerationInput
	Routed  *RoutedModel
	Channel model.ChannelModel
	Tier    *model.ChannelModelPriceTier
}

type ecommerceCandidateUnavailableError struct{ error }

func (e ecommerceCandidateUnavailableError) Unwrap() error { return e.error }

func ecommerceUnavailable(err error) error { return ecommerceCandidateUnavailableError{err} }

func ecommercePreparationCanRetry(err error) bool {
	var unavailable ecommerceCandidateUnavailableError
	return errors.As(err, &unavailable) || errors.Is(err, context.DeadlineExceeded)
}

// Resolve against the actual unhydrated request, then prepare a private copy
// using this provider's transport and media limits.
func (s *Service) prepareEcommerceTextCandidate(ctx context.Context, userID string, original canvasGenerationInput, candidate ecommerceStageCandidate) (ecommerceTextSelection, error) {
	selection := ecommerceTextSelection{Input: original}
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return selection, err
	}
	raw, err := json.Marshal(original)
	if err != nil {
		return selection, err
	}
	var request map[string]any
	if err := json.Unmarshal(raw, &request); err != nil {
		return selection, err
	}
	intent := ModelRequestIntentFromTaskInput(request, "canvas_text", "")
	ref := candidate.Ref
	if ref.LogicalModelID != "" {
		selection.Routed, err = s.ResolveLogicalModel(access, ref.LogicalModelID, intent)
		if err != nil {
			var appErr *AppError
			if errors.As(err, &appErr) && appErr.Status != 401 && appErr.Status != 403 {
				return selection, ecommerceUnavailable(err)
			}
			return selection, err
		}
		selection.Channel = selection.Routed.ChannelModel
		selection.Tier = selection.Routed.PriceTier
		intent = selection.Routed.Intent
	} else {
		row, lookupErr := s.repo.ChannelModel(ref.ChannelModelID)
		if lookupErr != nil {
			if errors.Is(lookupErr, gorm.ErrRecordNotFound) {
				return selection, ecommerceUnavailable(lookupErr)
			}
			return selection, lookupErr
		}
		if !row.Enabled || row.DeletedAt.Valid || !row.PriceConfigured || row.Capability != "text" || row.ChannelID != ref.ChannelID || row.ModelKey != ref.ModelKey {
			return selection, ecommerceUnavailable(ecommerceErr("UNAVAILABLE", "电商阶段模型已停用或变更"))
		}
		selection.Channel = *row
	}
	if err := access.requireChannel(selection.Channel.ChannelID); err != nil {
		return selection, err
	}
	channel, err := s.repo.SystemChannel(selection.Channel.ChannelID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return selection, ecommerceUnavailable(err)
		}
		return selection, err
	}
	if !channel.Enabled {
		return selection, ecommerceUnavailable(ecommerceErr("UNAVAILABLE", "电商阶段渠道已停用"))
	}
	if err := s.decryptSystemChannelSecrets(channel); err != nil {
		return selection, ecommerceUnavailable(err)
	}
	if _, err := ParseOutboundHeadersJSON(channel.HeadersJSON); err != nil {
		return selection, ecommerceUnavailable(err)
	}
	transport, err := s.repo.SystemSetting("channel_media_transport:" + channel.ID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return selection, err
	}
	if err == nil {
		var value ReferenceMediaTransport
		if err := json.Unmarshal([]byte(transport.ValueJSON), &value); err != nil {
			return selection, ecommerceUnavailable(err)
		}
		if _, err := normalizeReferenceMediaTransport(&value); err != nil {
			return selection, ecommerceUnavailable(err)
		}
	}
	if selection.Channel.Protocol == "" {
		return selection, ecommerceUnavailable(ecommerceErr("UNAVAILABLE", "电商阶段模型未配置协议"))
	}
	if _, err := ValidateOutboundURL(channel.BaseURL); err != nil {
		return selection, ecommerceUnavailable(err)
	}
	spec, err := channelModelCapabilitySpec(selection.Channel, s.protocolRegistry())
	if err != nil {
		return selection, ecommerceUnavailable(err)
	}
	if match := MatchCapability(spec, intent); !match.Matched {
		return selection, ecommerceUnavailable(modelCapabilityMismatchError(match))
	}
	if selection.Tier == nil {
		selection.Tier = channelModelPriceTierForIntent(selection.Channel, intent, spec)
	}
	if selection.Tier == nil && (selection.Routed == nil || selection.Routed.LogicalModel.PricePolicy == "channel") {
		return selection, ecommerceUnavailable(ecommerceErr("UNAVAILABLE", "电商阶段模型没有可用价格档"))
	}
	config := providerConfig{ChannelID: selection.Channel.ChannelID, ChannelModelKey: selection.Channel.ModelKey, Model: selection.Channel.ModelKey, SystemPrompt: original.Config.SystemPrompt}
	if selection.Tier != nil {
		config.PriceTierID, config.ProviderModelKey = selection.Tier.ID, selection.Tier.ProviderModelKey
	}
	config, err = s.resolveProviderConfig(config)
	if err != nil {
		return selection, err
	}
	if err := s.validateGenerationInterface("text", config.InterfaceType); err != nil {
		return selection, ecommerceUnavailable(err)
	}
	input := original
	input.Config = config
	input.ReferenceImages = append([]providerMedia(nil), original.ReferenceImages...)
	input.ReferenceVideos = append([]providerMedia(nil), original.ReferenceVideos...)
	input.ReferenceAudios = append([]providerMedia(nil), original.ReferenceAudios...)
	input.TextOptions.ThinkingLevel = defaultString(strings.TrimSpace(candidate.ThinkingLevel), ThinkingIntentAuto)
	input.MaxOutputTokens = 0
	if profile := config.CapabilityConfig; profile != nil && profile.Text != nil {
		input.MaxOutputTokens = profile.Text.MaxOutputTokens
		if err := validateModelPromptLength("文本", input.Prompt, profile.Text.References.PromptMaxChars); err != nil {
			return selection, ecommerceUnavailable(err)
		}
	}
	if strings.TrimSpace(config.APIKey) == "" || strings.TrimSpace(config.Model) == "" {
		return selection, ecommerceUnavailable(ecommerceErr("UNAVAILABLE", "电商阶段渠道缺少密钥或模型"))
	}
	if adapter, ok := protocolAdapterForContext(ctx, config.InterfaceType); ok && protocolAuthUsesSecretKey(adapter.Metadata().Auth) && strings.TrimSpace(config.SecretKey) == "" {
		return selection, ecommerceUnavailable(ecommerceErr("UNAVAILABLE", "电商阶段渠道缺少 Secret Key"))
	}
	if err := validateReferenceTransportProtocol(ctx, input); err != nil {
		return selection, ecommerceUnavailable(err)
	}
	if err := s.prepareEcommerceTextMedia(ctx, userID, &input); err != nil {
		return selection, err
	}
	selection.Input = input
	return selection, nil
}

func (s *Service) prepareEcommerceTextMedia(ctx context.Context, userID string, input *canvasGenerationInput) error {
	policy := providerMediaHydrationPolicyFor(ctx, *input)
	imagePolicy, err := referenceMediaPolicy(policy, input.Config.mediaTransport.Image, false)
	if err != nil {
		return ecommerceUnavailable(err)
	}
	if !imagePolicy.requireURL {
		imagePolicy.imageOnly, imagePolicy.preferURL = true, false
	}
	var limit int64
	if capability := input.Config.CapabilityConfig; capability != nil && capability.Text != nil {
		limit = capability.Text.References.MaxImageBytes
	}
	for index := range input.ReferenceImages {
		if err := ctx.Err(); err != nil {
			return err
		}
		media := &input.ReferenceImages[index]
		if !strings.HasPrefix(media.StorageKey, "resource:") {
			if imagePolicy.requireURL && (strings.TrimSpace(media.URL) == "" || strings.HasPrefix(media.URL, "data:")) {
				return ecommerceUnavailable(errors.New("当前模型要求参考图片 URL"))
			}
			if imagePolicy.forceBase64 && !strings.HasPrefix(media.DataURL, "data:") {
				return ecommerceUnavailable(errors.New("当前模型要求内嵌参考图片"))
			}
		}
		if err := s.hydrateProviderMedia(userID, media, imagePolicy); err != nil {
			return err
		}
		// Resource reads already verified ownership. Inline and remote images
		// use the same size check; URL-only providers retain their URL contract.
		var raw []byte
		var mime string
		if media.DataURL != "" {
			raw, mime, err = mediaBytes(*media)
		} else if media.URL != "" && (limit > 0 || !imagePolicy.requireURL) {
			raw, mime, err = getProviderExternalBinary(withProviderRequestKind(ctx, "download"), providerConfig{}, media.URL)
		} else {
			continue
		}
		if err != nil {
			return err
		}
		if int64(len(raw)) > textModelImageCompressionMaxInput {
			return errors.New(textModelImageOversizedMessage())
		}
		if imagePolicy.requireURL {
			if limit > 0 && int64(len(raw)) > limit {
				return ecommerceUnavailable(errors.New("参考图片文件超过当前模型大小限制"))
			}
			media.Bytes = int64(len(raw))
			continue
		}
		compressed := compressImageForTextModel(raw, mime, limit)
		if limit > 0 && int64(len(compressed.Data)) > limit {
			return ecommerceUnavailable(errors.New("参考图片文件超过当前模型大小限制"))
		}
		media.DataURL, media.URL = dataURL(compressed.MIME, compressed.Data), ""
		media.MimeType, media.Bytes = compressed.MIME, int64(len(compressed.Data))
		if compressed.Compressed {
			media.Width, media.Height = compressed.Width, compressed.Height
		}
	}
	otherMedia := *input
	otherMedia.ReferenceImages = nil
	return s.hydrateGenerationMedia(userID, &otherMedia, policy)
}

type ecommerceTextExecutionKey struct{}

type ecommerceTextExecution struct {
	service    *Service
	task       model.Task
	mu         sync.Mutex
	sequence   int
	receipts   []model.TextAttemptCost
	selections map[string]ecommerceTextSelection
}

// This path owns all attempts of an ecommerce task, including parallel batches.
// The generic route executor must not classify a backup failure as the primary.
func (s *Service) executeEcommerceTextTask(ctx context.Context, task *model.Task) (taskRouteExecutionResult, bool, error) {
	managed, err := s.ecommerceManagedTask(task)
	if err != nil || !managed {
		return taskRouteExecutionResult{}, managed, err
	}
	execution := &ecommerceTextExecution{service: s, task: *task, selections: map[string]ecommerceTextSelection{}}
	result, ops, taskErr := s.processTask(context.WithValue(ctx, ecommerceTextExecutionKey{}, execution), *task)
	if len(execution.receipts) != len(execution.selections) {
		return taskRouteExecutionResult{}, true, taskErr
	}
	if err := execution.complete(); err != nil {
		return taskRouteExecutionResult{}, true, err
	}
	*task = execution.task
	return taskRouteExecutionResult{result: result, canvasOps: ops, err: taskErr, providerSucceeded: taskErr == nil}, true, nil
}

func (e *ecommerceTextExecution) start(selection ecommerceTextSelection, batch string) (*model.RouteAttempt, model.TextAttemptCost, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.sequence++
	attempt := &model.RouteAttempt{ID: newID(), TaskID: e.task.ID, RouteRun: e.task.RouteRun, AttemptNumber: e.sequence, BatchKey: batch, ChannelModelID: selection.Channel.ID, ChannelID: selection.Channel.ChannelID, Status: "dispatching", DispatchState: "submission_unknown", StartedAt: time.Now()}
	if routed := selection.Routed; routed != nil {
		attempt.LogicalModelID, attempt.LogicalModelRevisionID, attempt.RouteID = routed.LogicalModel.ID, routed.Revision.ID, routed.Route.ID
	}
	receipt := model.TextAttemptCost{AttemptID: attempt.ID, BatchKey: batch, ChannelID: selection.Channel.ChannelID, ChannelModelID: selection.Channel.ID, Model: selection.Input.Config.Model, Status: "running", Submitted: true}
	if selection.Tier != nil {
		receipt.CostPricing, receipt.BillingMode = selection.Tier.CostPricing, selection.Tier.BillingMode
	}
	raw, err := json.Marshal(receipt)
	if err != nil {
		return nil, receipt, err
	}
	attempt.ExecutionJSON = string(raw)
	if err := e.service.repo.StartEcommerceTextAttempt(&e.task, attempt); err != nil {
		return nil, receipt, err
	}
	e.selections[attempt.ID] = selection
	return attempt, receipt, nil
}

type ecommerceAttemptObservation struct {
	mu         sync.Mutex
	logs       []model.ApiCallLog
	persistErr error
}

func (o *ecommerceAttemptObservation) failedToPersist(err error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.persistErr = err
}

func (o *ecommerceAttemptObservation) record(call model.ApiCallLog) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.logs = append(o.logs, call)
}

func (e *ecommerceTextExecution) finish(attempt *model.RouteAttempt, receipt model.TextAttemptCost, observed *ecommerceAttemptObservation, taskErr error) error {
	now := time.Now()
	attempt.CompletedAt = &now
	attempt.Status, attempt.DispatchState = "succeeded", "accepted"
	receipt.Status, receipt.UsageKnown, receipt.NoCharge = "succeeded", true, true
	receipt.ChargeKnown = true
	if taskErr != nil {
		attempt.Status, receipt.Status = "failed", "failed"
		attempt.FailureCode = routeFailureCode(taskErr)
		attempt.FailureMessage = truncateRunes(taskFailureMessage(taskErr), 1000)
		attempt.DispatchState = "submission_unknown"
	}
	observed.mu.Lock()
	for _, call := range observed.logs {
		if !call.Billable {
			continue
		}
		receipt.Submitted = true
		if call.StatusCode == 401 || call.StatusCode == 403 || call.StatusCode == 404 || call.StatusCode == 429 || strings.HasPrefix(call.ErrorCode, "channel_") {
			continue
		}
		receipt.NoCharge = false
		receipt.Requests++
		if call.Status != model.ApiCallStatusSucceeded {
			receipt.ChargeKnown = false
		}
		if !call.UsageAvailable {
			receipt.UsageKnown = false
		}
		receipt.InputTokens += call.InputTokens
		receipt.OutputTokens += call.OutputTokens
		receipt.CachedTokens += call.CachedTokens
		receipt.CacheWriteTokens += call.CacheWriteTokens
		if call.ProviderRequestID != "" {
			attempt.ProviderRequestID = call.ProviderRequestID
		}
	}
	observed.mu.Unlock()
	if receipt.NoCharge && taskErr != nil {
		attempt.DispatchState = "rejected_no_job"
	}
	raw, err := json.Marshal(receipt)
	if err != nil {
		return err
	}
	attempt.ExecutionJSON = string(raw)
	if err := e.service.repo.FinishEcommerceTextAttempt(&e.task, attempt); err != nil {
		return err
	}
	e.mu.Lock()
	e.receipts = append(e.receipts, receipt)
	e.mu.Unlock()
	return nil
}

func (e *ecommerceTextExecution) run(ctx context.Context, input canvasGenerationInput, batch string, validate func(map[string]any) error) (map[string]any, error) {
	candidates := ecommerceCandidateSnapshot(input.Metadata)
	var failures []error
	for index, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		callCtx, cancel := ecommerceAttemptContext(ctx, ecommerceConfig().TextTimeout, len(candidates)-index)
		selection, err := e.service.prepareEcommerceTextCandidate(callCtx, e.task.UserID, input, candidate)
		if err != nil {
			cancel()
			failures = append(failures, err)
			if !ecommercePreparationCanRetry(err) {
				return nil, err
			}
			continue
		}
		attempt, receipt, err := e.start(selection, batch)
		if err != nil {
			cancel()
			return nil, err
		}
		observation := &ecommerceAttemptObservation{}
		callCtx = withProviderAnalyticsConfig(callCtx, selection.Input.Config)
		metadata, _ := callCtx.Value(providerAnalyticsKey{}).(providerAnalyticsContext)
		metadata.RequestID, metadata.ProviderRequestID = attempt.ID, ""
		metadata.EcommerceAttempt = observation
		callCtx = withProviderSubmissionKey(context.WithValue(callCtx, providerAnalyticsKey{}, metadata), attempt)
		result, callErr := runTextTask(callCtx, selection.Input)
		cancel()
		observation.mu.Lock()
		persistenceErr := observation.persistErr
		observation.mu.Unlock()
		if persistenceErr != nil {
			return nil, persistenceErr
		}
		if ctx.Err() != nil {
			callErr = ctx.Err()
		}
		if callErr == nil && validate != nil {
			callErr = validate(result)
			if callErr != nil {
				var invalid ecommerceResultValidationError
				if !errors.As(callErr, &invalid) {
					if finishErr := e.finish(attempt, receipt, observation, callErr); finishErr != nil {
						return nil, finishErr
					}
					return nil, callErr
				}
			}
		}
		if finishErr := e.finish(attempt, receipt, observation, callErr); finishErr != nil {
			return nil, finishErr
		}
		if callErr == nil {
			return result, nil
		}
		failures = append(failures, callErr)
		slog.Warn("ecommerce text attempt failed", "taskId", e.task.ID, "batch", batch, "model", selection.Input.Config.Model, "fallback", index > 0, "error", safeProviderLogError(callErr))
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return nil, errors.Join(failures...)
}

func (e *ecommerceTextExecution) complete() error {
	if len(e.receipts) == 0 {
		return nil
	}
	var chosen *ecommerceTextSelection
	mixed := false
	for _, receipt := range e.receipts {
		if receipt.Status != "succeeded" {
			continue
		}
		selection := e.selections[receipt.AttemptID]
		if chosen != nil && chosen.Channel.ID != selection.Channel.ID {
			mixed = true
		}
		chosen = &selection
	}
	if chosen == nil {
		selection := e.selections[e.receipts[len(e.receipts)-1].AttemptID]
		chosen = &selection
	}
	raw, err := e.service.decryptTaskInputJSON(e.task.InputJSON)
	if err != nil {
		return err
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(raw), &input); err != nil {
		return err
	}
	e.task.Model, e.task.ChannelModelID = chosen.Input.Config.Model, chosen.Channel.ID
	e.task.Provider = "managed"
	e.task.LogicalModelID, e.task.LogicalModelRevisionID, e.task.RouteID = "", "", ""
	if routed := chosen.Routed; routed != nil {
		e.task.LogicalModelID, e.task.LogicalModelRevisionID, e.task.RouteID = routed.LogicalModel.ID, routed.Revision.ID, routed.Route.ID
	}
	config := providerConfig{ChannelID: chosen.Channel.ChannelID, ChannelModelKey: chosen.Channel.ModelKey, Model: chosen.Channel.ModelKey, SystemPrompt: chosen.Input.Config.SystemPrompt}
	if chosen.Tier != nil {
		config.PriceTierID, config.ProviderModelKey = chosen.Tier.ID, chosen.Tier.ProviderModelKey
	}
	if mixed {
		e.task.Model, e.task.ChannelModelID = "mixed", ""
		e.task.LogicalModelID, e.task.LogicalModelRevisionID, e.task.RouteID = "", "", ""
	}
	configJSON, err := json.Marshal(config)
	if err != nil {
		return err
	}
	var configMap map[string]any
	if err := json.Unmarshal(configJSON, &configMap); err != nil {
		return err
	}
	input["config"] = configMap
	if err := e.service.protectTaskSecrets(input); err != nil {
		return err
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return err
	}
	if err := e.service.repo.CompleteEcommerceTextExecution(&e.task, e.receipts, string(encoded)); err != nil {
		return err
	}
	e.task.InputJSON = string(encoded)
	return nil
}

func (s *Service) runEcommerceQueuedText(ctx context.Context, input canvasGenerationInput) (map[string]any, error) {
	execution, ok := ctx.Value(ecommerceTextExecutionKey{}).(*ecommerceTextExecution)
	if !ok {
		return nil, errors.New("电商文本任务缺少受控执行上下文")
	}
	if draft, batchable := ecommercePlanningBatchable(input); batchable {
		result, err := runEcommercePlanningBatches(ctx, input, draft, execution.run)
		if err == nil {
			err = s.validateEcommerceWorkbenchResult(execution.task.UserID, input, result)
		}
		return result, err
	}
	return execution.run(ctx, input, "stage", func(result map[string]any) error {
		if err := s.validateEcommerceWorkbenchResult(execution.task.UserID, input, result); err != nil {
			return err
		}
		if operation := metadataString(input.Metadata, "promptTemplateOperation"); operation != "" {
			if err := validatePromptTemplateResult(operation, result); err != nil {
				return ecommerceInvalidResult(err)
			}
		}
		return nil
	})
}
