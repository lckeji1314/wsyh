package app

import (
	"fmt"
	"net/url"
	"os"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

// Two independent pools and service locks model different backend processes.
// Only the test schema and the local storage directory are shared. No worker starts.
func ecommercePostgresServices(t *testing.T) (*Service, *Service, *gorm.DB, *model.User) {
	t.Helper()
	dsn := os.Getenv("CANVAS_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("set CANVAS_TEST_POSTGRES_DSN to an isolated PostgreSQL test URL")
	}
	parsed, err := url.Parse(dsn)
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") {
		t.Fatal("CANVAS_TEST_POSTGRES_DSN must be a PostgreSQL URL")
	}
	t.Setenv("AI_MODE", "disabled")
	open := func(dsn string) *gorm.DB {
		t.Helper()
		db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
		if err != nil {
			t.Fatal("could not open isolated PostgreSQL connection")
		}
		conn, err := db.DB()
		if err != nil {
			t.Fatal(err)
		}
		conn.SetMaxOpenConns(3)
		t.Cleanup(func() { _ = conn.Close() })
		return db
	}
	adminDB := open(dsn)
	schema := fmt.Sprintf("ecommerce_services_%d_%d", os.Getpid(), time.Now().UnixNano())
	if err = adminDB.Exec("CREATE SCHEMA " + schema).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := adminDB.Exec("DROP SCHEMA " + schema + " CASCADE").Error; err != nil {
			t.Error(err)
		}
	})
	q := parsed.Query()
	q.Set("search_path", schema)
	q.Set("lock_timeout", "10000")
	q.Set("statement_timeout", "45000")
	parsed.RawQuery = q.Encode()
	first, second := open(parsed.String()), open(parsed.String())
	for _, db := range []*gorm.DB{first, second} {
		var name string
		if err := db.Raw("SELECT current_schema()").Scan(&name).Error; err != nil || name != schema {
			t.Fatalf("wrong PostgreSQL schema: %q, %v", name, err)
		}
	}
	a, _, _, _ := creationTestServiceOnDatabase(t, first)
	b := &Service{repo: repository.New(second), dataDir: a.dataDir, disablePiRuntime: true, legacyCloudAgentRootTask: true}
	for _, svc := range []*Service{a, b} {
		svc.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
		svc.platformDomain().Coordinator = svc.coordinator
	}
	admin := &model.User{ID: "admin", Username: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	if err := first.Create(admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := first.Create(&model.ModelChannel{ID: "stage-channel", Scope: model.ChannelScopeSystem, Enabled: true, Name: "电商并发验收"}).Error; err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"vision-a", "planner-b", "fallback-f"} {
		profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), key)
		profile.Text.References.MaxImages = 4
		item := model.ChannelModel{ID: key, ChannelID: "stage-channel", ModelKey: key, DisplayName: key, Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, profile), BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}
		tier := model.ChannelModelPriceTier{ID: key + "-tier", ChannelModelID: key, SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}
		if err := first.Create(&item).Error; err != nil {
			t.Fatal(err)
		}
		if err := first.Create(&tier).Error; err != nil {
			t.Fatal(err)
		}
	}
	return a, b, first, admin
}

func raceEcommercePostgres(t *testing.T, a, b *Service, submit func(*Service, int) (string, error)) string {
	t.Helper()
	type reply struct {
		id  string
		err error
	}
	start := make(chan struct{})
	done := make(chan reply, 2)
	for i, svc := range []*Service{a, b} {
		go func() {
			<-start
			id, err := submit(svc, i)
			done <- reply{id, err}
		}()
	}
	close(start)
	x, y := <-done, <-done
	if x.err != nil || y.err != nil || x.id == "" || x.id != y.id {
		t.Fatalf("concurrent receipts: %q (%v) versus %q (%v)", x.id, x.err, y.id, y.err)
	}
	return x.id
}

func assertEcommercePostgresCharge(t *testing.T, db *gorm.DB, taskID string, amount int64) {
	t.Helper()
	var tasks []model.Task
	if err := db.Where("user_id = ? AND type = ?", "user", "canvas_text").Find(&tasks).Error; err != nil || len(tasks) != 1 || tasks[0].ID != taskID {
		t.Fatalf("expected one accepted text task, got %d: %v", len(tasks), err)
	}
	var orders []model.BillingOrder
	if err := db.Where("user_id = ?", "user").Find(&orders).Error; err != nil || len(orders) != 1 {
		t.Fatalf("expected one order, got %d: %v", len(orders), err)
	}
	order := orders[0]
	if amount <= 0 || order.TaskID != taskID || order.ID != tasks[0].BillingOrderID || order.AmountMicrocredits != amount || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != amount {
		t.Fatal("order not bound to the accepted task and quoted ceiling")
	}
	var account model.CreditAccount
	if err := db.Where("user_id = ?", "user").Take(&account).Error; err != nil || account.AvailableMicrocredits != 10000-amount || account.ReservedMicrocredits != amount {
		t.Fatalf("unexpected balance %d/%d: %v", account.AvailableMicrocredits, account.ReservedMicrocredits, err)
	}
	var entries []model.CreditLedgerEntry
	if err := db.Where("billing_order_id = ?", order.ID).Find(&entries).Error; err != nil || len(entries) != 1 || entries[0].ReservedDeltaMicrocredits != amount {
		t.Fatalf("expected one ledger reservation of %d, got %v: %v", amount, entries, err)
	}
}
