package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func decodeNovelImportRequest(c *gin.Context, request any) bool {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 65<<20)
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	err := decoder.Decode(request)
	if err == nil {
		if tail := decoder.Decode(new(any)); tail != io.EOF {
			if tail == nil {
				tail = errors.New("multiple JSON values")
			}
			err = tail
		}
	}
	if err == nil {
		return true
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		failService(c, &service.AppError{Status: 413, Code: 413, Reason: "novel_import_too_large", Message: "项目资料包超过 64 MiB 导入限制。"})
	} else {
		failService(c, &service.AppError{Status: 400, Code: 400, Reason: "novel_import_invalid_package", Message: "导入请求不是有效 JSON，或包含不支持的字段。"})
	}
	return false
}

func RegisterNovelRoutes(r *gin.RouterGroup, svc *service.Service) {
	registerNovelPlanningRoutes(r, svc)
	registerNovelReferenceRoutes(r, svc)
	registerNovelWorkflowRoutes(r, svc)
	r.PATCH("/novels/:id/settings", novelStrictJSON(svc, func(userID string, c *gin.Context, req service.UpdateNovelSettingsRequest) (any, error) {
		return svc.UpdateNovelSettings(userID, c.Param("id"), req)
	}))
	r.POST("/novels/import/preview", func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.NovelProjectImportPreviewRequest
		if !decodeNovelImportRequest(c, &req) {
			return
		}
		result, err := svc.PreviewNovelProjectImport(c.Request.Context(), user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.POST("/novels/import", func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.NovelProjectImportRequest
		if !decodeNovelImportRequest(c, &req) {
			return
		}
		result, err := svc.ImportNovelProject(c.Request.Context(), user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.GET("/novels/imports/:requestId", func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.NovelProjectImportResult(c.Request.Context(), user.ID, c.Param("requestId"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.GET("/novels/:id/export", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.ExportNovelProject(c.Request.Context(), user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "no-store")
		ok(c, result)
	})
	r.POST("/novels/:id/chapters/:chapterId/batches/preview", novelStrictJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelChapterBatchRequest) (any, error) {
		return svc.PreviewNovelChapterBatch(userID, c.Param("id"), c.Param("chapterId"), req)
	}))
	r.POST("/novels/:id/chapters/:chapterId/batches", novelStrictJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelChapterBatchRequest) (any, error) {
		return svc.GenerateNovelChapterBatch(userID, c.Param("id"), c.Param("chapterId"), req)
	}))
	r.GET("/novels/:id/review", novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		return svc.NovelReview(userID, c.Param("id"))
	}))
	r.GET("/novels/:id/tasks", novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		pageSize, err := parsePositiveQueryInt(c.Query("pageSize"), 20)
		if err != nil {
			return nil, service.BadAuthRequest("每页任务数必须在 1 至 100 之间")
		}
		return svc.NovelTasks(userID, c.Param("id"), pageSize, c.Query("cursor"))
	}))
	// 创建小说项目
	r.POST("/novels", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}

		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req service.CreateNovelRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}

		project, err := svc.CreateNovelProject(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}

		ok(c, project)
	})

	r.PUT("/novels/:id/draft", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req service.CreateNovelRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		project, err := svc.SaveNovelDraft(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, project)
	})

	// 获取小说项目列表
	r.GET("/novels", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}

		page, pageErr := strconv.Atoi(c.DefaultQuery("page", "1"))
		pageSize, sizeErr := strconv.Atoi(c.DefaultQuery("pageSize", "20"))
		if pageErr != nil || sizeErr != nil || page < 1 || pageSize < 1 || pageSize > 100 {
			fail(c, http.StatusBadRequest, errors.New("分页参数无效"))
			return
		}

		offset := (page - 1) * pageSize
		projects, total, err := svc.GetNovelProjects(user.ID, c.Query("status"), offset, pageSize)
		if err != nil {
			failService(c, err)
			return
		}

		ok(c, gin.H{
			"projects": projects,
			"total":    total,
			"page":     page,
			"pageSize": pageSize,
		})
	})

	// 获取小说项目详情
	r.GET("/novels/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}

		project, chapters, err := svc.GetNovelProject(user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}

		ok(c, gin.H{
			"project":  project,
			"chapters": chapters,
		})
	})

	// 删除小说项目
	r.DELETE("/novels/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}

		if err := svc.DeleteNovelProject(user.ID, c.Param("id")); err != nil {
			failService(c, err)
			return
		}

		ok(c, gin.H{"deleted": true})
	})

	// 预估小说生成成本
	r.POST("/novels/estimate", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}

		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10)
		var req service.NovelEstimateRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}

		estimate, err := svc.EstimateNovel(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}

		ok(c, estimate)
	})

	r.POST("/novels/:id/chapters", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req service.CreateNovelChapterRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		chapter, err := svc.CreateNovelChapter(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, chapter)
	})

	r.PUT("/novels/:id/chapters/:chapterId", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req service.SaveNovelChapterRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		chapter, err := svc.SaveNovelChapter(user.ID, c.Param("id"), c.Param("chapterId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, chapter)
	})

	r.GET("/novels/:id/chapters/:chapterId/workspace", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		workspace, err := svc.NovelChapterWorkspace(user.ID, c.Param("id"), c.Param("chapterId"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, workspace)
	})

	r.POST("/novels/:id/chapters/:chapterId/preview", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req service.GenerateNovelChapterRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		preview, err := svc.PreviewNovelWriting(user.ID, c.Param("id"), c.Param("chapterId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, preview)
	})

	r.POST("/novels/:id/chapters/:chapterId/generate", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req service.GenerateNovelChapterRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		generation, err := svc.GenerateNovelChapter(user.ID, c.Param("id"), c.Param("chapterId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, generation)
	})

	r.PUT("/novels/:id/chapters/:chapterId/candidates/:candidateId", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req service.SaveNovelCandidateRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		candidate, err := svc.SaveNovelCandidate(user.ID, c.Param("id"), c.Param("chapterId"), c.Param("candidateId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, candidate)
	})

	r.POST("/novels/:id/chapters/:chapterId/candidates/:candidateId/adopt", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10)
		var req service.AdoptNovelCandidateRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		adoption, err := svc.AdoptNovelCandidate(user.ID, c.Param("id"), c.Param("chapterId"), c.Param("candidateId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, adoption)
	})

	r.POST("/novels/:id/chapters/:chapterId/candidates/:candidateId/discard", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10)
		var req service.NovelRevisionRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		candidate, err := svc.DiscardNovelCandidate(user.ID, c.Param("id"), c.Param("chapterId"), c.Param("candidateId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, candidate)
	})

	r.POST("/novels/:id/chapters/:chapterId/versions/:versionId/restore", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10)
		var req service.NovelRevisionRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		chapter, err := svc.RestoreNovelChapterVersion(user.ID, c.Param("id"), c.Param("chapterId"), c.Param("versionId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, chapter)
	})
}

// Paid batch and workflow commands must reject unsupported intent instead of
// silently interpreting it as another generation or control operation.
func novelStrictJSON[T any](svc *service.Service, action func(string, *gin.Context, T) (any, error)) gin.HandlerFunc {
	return func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req T
		decoder := json.NewDecoder(c.Request.Body)
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		if err := decoder.Decode(new(any)); err != io.EOF {
			fail(c, http.StatusBadRequest, errors.New("请求体必须是一个 JSON 对象"))
			return
		}
		result, err := action(user.ID, c, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}
}
