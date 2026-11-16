package app

import (
	"yingce/backend/internal/inspirations"
	"yingce/backend/internal/model"
)

type UserInspirationInput = inspirations.UserEntryInput

func (s *Service) UserInspirations(userID string) ([]model.UserInspiration, error) {
	return s.inspirationFeedDomain().UserEntries(userID)
}

func (s *Service) UserInspiration(userID, id string) (*model.UserInspiration, error) {
	return s.inspirationFeedDomain().UserEntry(userID, id)
}

func (s *Service) CreateUserInspiration(userID string, input UserInspirationInput) (*model.UserInspiration, error) {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	return s.inspirationFeedDomain().CreateUserEntry(userID, input)
}

func (s *Service) UpdateUserInspiration(userID, id string, input UserInspirationInput) (*model.UserInspiration, error) {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	return s.inspirationFeedDomain().UpdateUserEntry(userID, id, input)
}

func (s *Service) DeleteUserInspiration(userID, id string) error {
	return s.inspirationFeedDomain().DeleteUserEntry(userID, id)
}
