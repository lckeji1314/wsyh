package app

import (
	"strings"
	"testing"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
)

func TestCloudAgentActionContractDetectsDirectDramaWrite(t *testing.T) {
	contract := cloudAgentActionContractFor("把刚才生成的小说直接写入短剧制作台", &CloudAgentPageContext{Kind: "workspace", PageID: "home"})
	if contract.RequiredTool != agenttool.DramaProjectCreate {
		t.Fatalf("required tool = %q", contract.RequiredTool)
	}
	if cloudAgentActionContractFor("帮我想一个短剧方向", &CloudAgentPageContext{Kind: "workspace", PageID: "home"}).RequiredTool != "" {
		t.Fatal("creative discussion was treated as an immediate write")
	}
}

func TestCloudAgentActionContractSeparatesQuestionsNegationsAndEpisodes(t *testing.T) {
	for _, prompt := range []string{
		"怎么创建短剧",
		"能不能直接写入短剧制作台",
		"不要创建短剧",
		"我想了解创建短剧的流程",
	} {
		if contract := cloudAgentActionContractFor(prompt, &CloudAgentPageContext{Kind: "workspace", PageID: "home"}); contract.RequiredTool != "" {
			t.Fatalf("prompt %q incorrectly required %s", prompt, contract.RequiredTool)
		}
	}
	if contract := cloudAgentActionContractFor("创建一个短剧项目", &CloudAgentPageContext{Kind: "workspace", PageID: "home"}); contract.RequiredTool != agenttool.DramaProjectCreate {
		t.Fatalf("project creation contract = %+v", contract)
	}
	if contract := cloudAgentActionContractFor("添加第三章正文", &CloudAgentPageContext{Kind: "drama", ProjectID: "project"}); contract.RequiredTool != agenttool.DramaEpisodeCreate {
		t.Fatalf("episode creation contract = %+v", contract)
	}
	if contract := cloudAgentActionContractFor("添加第三章正文", &CloudAgentPageContext{Kind: "workspace", PageID: "home"}); contract.RequiredTool != "" {
		t.Fatalf("episode creation escaped its drama page scope: %+v", contract)
	}
}

func TestCloudAgentActionContractRequiresARealToolReceipt(t *testing.T) {
	call := cloudAgentStoryboardCall(t, agenttool.DramaProjectCreate, "create", map[string]any{"title": "作品", "sourceText": "第一章 正文", "sourceFormat": "novel"})
	state := &cloudAgentRuntime{
		Request: CloudAgentRequest{ActionContract: cloudAgentActionContract{RequiredTool: agenttool.DramaProjectCreate}},
		Canonical: canonicalAgentRequest{Messages: []map[string]any{
			{"role": "assistant", "tool_calls": []map[string]any{{"id": call.ID, "function": map[string]any{"name": call.Function.Name, "arguments": call.Function.Arguments}}}},
			{"role": "tool", "tool_call_id": call.ID, "content": `{"status":"requested"}`},
		}},
	}
	if cloudAgentActionContractSatisfied(state) {
		t.Fatal("a requested but unapplied tool receipt satisfied the contract")
	}
	state.Canonical.Messages[1]["content"] = `{"status":"applied","projectId":"project-1"}`
	if cloudAgentActionContractSatisfied(state) {
		t.Fatal("projected history cannot prove that a write happened in this run")
	}
	state.observeRequiredAction(call.Function.Name, map[string]any{"status": "requested"}, nil)
	if cloudAgentActionContractSatisfied(state) {
		t.Fatal("requested is not an applied receipt")
	}
	cloudAgentToolResult("run", state, call, map[string]any{"status": "applied", "projectId": "project-1"}, nil)
	if !cloudAgentActionContractSatisfied(state) {
		t.Fatal("applied tool receipt did not satisfy the contract")
	}
	page := &CloudAgentPageContext{Kind: "drama", ProjectID: "project-1"}
	state = &cloudAgentRuntime{Request: CloudAgentRequest{PageContext: page, ActionContract: cloudAgentActionContractFor("新增第二集", page)}}
	for _, result := range []map[string]any{
		{"status": "applied", "projectId": "project-1"},
		{"status": "applied", "projectId": "another", "episodeId": "episode-2"},
	} {
		state.observeRequiredAction(agenttool.DramaEpisodeCreate, result, nil)
		if cloudAgentActionContractSatisfied(state) {
			t.Fatal("缺少分集或项目不匹配时不能认定已交付")
		}
	}
	state.observeRequiredAction(agenttool.DramaEpisodeCreate, map[string]any{"status": "applied", "projectId": "project-1", "episodeId": "episode-2"}, nil)
	if !cloudAgentActionContractSatisfied(state) {
		t.Fatal("未识别当前作品的分集回执")
	}
}

func TestCloudAgentActionContractIntentAndInterjection(t *testing.T) {
	page := &CloudAgentPageContext{Kind: "drama", ProjectID: "project", View: "script"}
	for _, prompt := range []string{"只分析这部短剧的创新点", "重新润色这段短剧对白，只发文字", "给第二集加一点悬念", "给第一集加句台词", "给第二集新增一段对白", "先帮我构思一个准备写入短剧制作台的大纲，先别建项目", "创建短剧分镜提示词", "先不要创建短剧", "帮我生成短剧海报", "不做成短剧，改为写歌", `{"type":"form_answer","fieldTitles":{"title":"创建短剧项目"}}`} {
		for _, scope := range []*CloudAgentPageContext{nil, page} {
			if action := cloudAgentActionContractFor(prompt, scope); action.RequiredTool != "" {
				t.Errorf("%s 意外触发 %+v", prompt, action)
			}
		}
	}
	if cloudAgentActionContractFor("创建短剧项目\n先不要写入", nil).RequiredTool != "" {
		t.Fatal("多行消息末尾已取消写入")
	}
	if cloudAgentActionContractFor("创建短剧项目", page).RequiredTool != "" {
		t.Fatal("当前短剧页禁止强制新建其他作品")
	}
	if action := cloudAgentActionContractFor("在这部短剧里新增第二集", page); action.RequiredTool != agenttool.DramaEpisodeCreate {
		t.Fatal(action)
	}
	req := agentTestRequest()
	req.Prompt = "直接写入短剧制作台"
	if cloudAgentRequestAction(req).RequiredTool != "" {
		t.Fatal("只读要求写入")
	}
	req.PermissionMode = "auto"
	req.ActionContract = cloudAgentRequestAction(req)
	for _, pi := range []bool{true, false} {
		state := cloudAgentRuntime{Request: req, RequiredActionNudged: true}
		for _, text := range []string{"标题改成《长夜》", "只改标题，其他照旧", "取消配乐，标题不变", "等等，先别创建，只看正文"} {
			state.PendingInterjections = []cloudAgentInterjection{{ID: text, Text: text}}
			if pi {
				cloudAgentPiDeliverInterjections("r", &state)
			} else {
				cloudAgentDrainInterjections("r", &state)
			}
			if strings.Contains(text, "标题") && (state.Request.ActionContract.RequiredTool != agenttool.DramaProjectCreate || !state.RequiredActionNudged) {
				t.Fatal("标题补充不应重置目标")
			}
		}
		if state.Request.ActionContract.RequiredTool != "" || state.RequiredActionNudged {
			t.Fatal("插话未撤销目标")
		}
	}
}

func TestCloudAgentActionContractInheritsOnlyQuestionAnswers(t *testing.T) {
	for _, tc := range []struct {
		question, prompt, mode string
		want                   bool
	}{
		{"form", `{"type":"form_answer","questionId":"q1","answers":{"style":"写实"},"fieldTitles":{"style":"不要创建"}}`, "auto", true},
		{"form", `{"type":"form_answer","questionId":"q2","answers":{"style":"写实"}}`, "auto", false},
		{"form", `{"type":"form_answer","questionId":"q1","answers":{"style":"写实"},"additionalNotes":"先别创建"}`, "auto", false},
		{"form", `{"type":"form_answer","questionId":"q1","answers":{"style":"写实"},"additionalNotes":"换成帮我写首歌"}`, "auto", false},
		{"form", `{"type":"form_answer","questionId":"q1","answers":{"style":"只看大纲"}}`, "auto", false},
		{"choice", "真人写实", "auto", true},
		{"choice", "直接开始", "auto", true},
		{"choice", "按推荐方案开始", "auto", true},
		{"changedScope", "直接开始", "auto", false},
		{"applied", "真人写实", "auto", false},
		{"failed", "真人写实", "auto", false},
		{"choice", "算了，帮我写一首歌", "auto", false},
		{"choice", "真人写实", "read_only", false},
	} {
		t.Run(tc.mode+tc.prompt, func(t *testing.T) {
			s, db, root := interjectionPiRoot(t)
			run, state := agentInterjectionState(t, s, root.ID)
			run.Status = "running"
			state.Request.PermissionMode = "auto"
			state.Request.ActionContract = cloudAgentActionContractFor("创建一个短剧项目", nil)
			if tc.question == "applied" || tc.question == "failed" {
				state.RequiredActionOutcome = tc.question
			}
			args := map[string]any{"question": "风格？", "questionId": "q1", "options": []map[string]any{{"label": "真人写实"}, {"label": "动画"}}}
			if tc.question == "form" {
				delete(args, "options")
				args["fields"] = []map[string]any{{"id": "style", "title": "风格", "type": "text", "required": true}}
			}
			state.Calls = []cloudAgentCall{cloudAgentStoryboardCall(t, "ask_user", "q", args)}
			interjectionSaveState(t, s, db, run, &state)
			run, state = agentInterjectionState(t, s, root.ID)
			if err := s.advanceCloudAgentTool(run, &state); err != nil {
				t.Fatal(err)
			}
			next := agentTestRequest()
			next.IdempotencyKey = "new-turn-key"
			next.Prompt, next.PermissionMode = tc.prompt, tc.mode
			if tc.question == "changedScope" {
				next.ContextScope = nil
			}
			child, err := s.CreateCloudAgentRun("user", next, run.ID)
			if err != nil {
				t.Fatal(err)
			}
			_, saved := agentInterjectionState(t, s, child.ID)
			if (saved.Request.ActionContract.RequiredTool == agenttool.DramaProjectCreate) != tc.want {
				t.Fatalf("继承错误 %+v", saved.Request.ActionContract)
			}
			replay, err := s.CreateCloudAgentRun("user", next, run.ID)
			if err != nil || replay.ID != child.ID {
				t.Fatalf("回答重放失败: %v", err)
			}
		})
	}
}

func TestCloudAgentActionContractFailureNotRetried(t *testing.T) {
	run := &model.CloudAgentExecution{ID: "r"}
	state := &cloudAgentRuntime{Request: CloudAgentRequest{PermissionMode: "auto", ActionContract: cloudAgentActionContractFor("创建短剧项目", nil)}}
	state.observeRequiredAction(agenttool.DramaProjectCreate, nil, BadAuthRequest("写入被拒绝"))
	if prompt, handled := cloudAgentFinishRequiredAction(run, state); !handled || prompt != "" || run.Status != "failed" || !strings.Contains(run.FailureMessage, "工具返回错误") {
		t.Fatalf("unexpected outcome: %q, %+v", prompt, run)
	}
}
