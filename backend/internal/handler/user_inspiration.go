package handler

import (
	"net/http"

	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func RegisterUserInspirationRoutes(r *gin.RouterGroup, svc *service.Service) {
	group := r.Group("/inspirations")
	group.Use(func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		c.Next()
	})
	group.GET("", func(c *gin.Context) {
		userID, err := userInspirationReaderID(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		entries, err := svc.UserInspirations(userID)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"entries": entries})
	})
	group.GET("/:id", func(c *gin.Context) {
		userID, err := userInspirationReaderID(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		entry, err := svc.UserInspiration(userID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, entry)
	})
	group.POST("", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var input service.UserInspirationInput
		if err := c.ShouldBindJSON(&input); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		entry, err := svc.CreateUserInspiration(user.ID, input)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, entry)
	})
	group.PUT("/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var input service.UserInspirationInput
		if err := c.ShouldBindJSON(&input); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		entry, err := svc.UpdateUserInspiration(user.ID, c.Param("id"), input)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, entry)
	})
	group.DELETE("/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if err := svc.DeleteUserInspiration(user.ID, c.Param("id")); err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"ok": true})
	})
}

func userInspirationReaderID(c *gin.Context, svc *service.Service) (string, error) {
	expectedUser := c.GetHeader("X-Canvas-Expected-User")
	if sessionCookie(c) == "" && (expectedUser == "" || expectedUser == "guest") {
		return "", nil
	}
	user, err := currentUser(c, svc)
	if err != nil {
		return "", err
	}
	return user.ID, nil
}
