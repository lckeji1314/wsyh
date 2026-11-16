#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

usage() {
  cat <<'USAGE'
在官方 Linux 部署目录运行（当前目录须有 docker-compose.deploy.yml 和 .env）：
  bash scripts/remove-novel-data-postgres.sh --dry-run
  bash scripts/remove-novel-data-postgres.sh --apply
  bash scripts/remove-novel-data-postgres.sh --apply --resume-files /绝对路径/备份目录

默认 --dry-run：只读取数据库，临时表在事务结束时回滚，不停服务、不删数据。
仅支持 PostgreSQL 17+、schema_migrations 最新版本恰为 121 的官方部署。
--apply 会停 web/backend/yingce-agent/migrate，备份全库和目标技能包后清理。
活动任务、待清理 Agent、未结算账单及不确定 MCP 回执都会阻止操作。
仅删除已结束且无计费/产物关联的小说 Agent 根任务及其日志。
真实生成任务、账单、积分、迁移记录、共享记忆和用户自定义分类均保留。
数据库成功但文件清理失败时，用原备份目录 --resume-files 重试；先去掉
--apply 可只核对。不要手改 skills.txt 或 SHA256SUMS。
执行期间不要运行升级器或其他写入程序。完成后不会自动重启旧镜像；
须先切换到已移除小说模块的版本，再 docker compose -f docker-compose.deploy.yml up -d。
USAGE
}

fail() { printf '错误：%s\n' "$*" >&2; exit 1; }
mode=dry-run
resume_dir=
backup_dir=
stopped=false
database_committed=false
while (($#)); do
  case "$1" in
    --dry-run) mode=dry-run ;;
    --apply) mode=apply ;;
    --resume-files)
      (($# >= 2)) || fail '--resume-files 需要备份目录'
      resume_dir=$2
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail "未知参数：$1" ;;
  esac
  shift
done

on_exit() {
  local status=$?
  if ((status != 0)); then
    printf '清理中止（退出码 %s）。\n' "$status" >&2
    [[ -z "$backup_dir" ]] || printf '保留的备份及精确清单：%s\n' "$backup_dir" >&2
    if [[ "$database_committed" == true ]]; then
      printf '数据库已提交；文件可能只完成一部分。用原目录 --apply --resume-files 重试。\n' >&2
    fi
    [[ "$stopped" == false ]] || printf '服务保持停止；核对失败原因后再操作，不自动启动旧镜像。\n' >&2
  fi
}
trap on_exit EXIT

[[ -f docker-compose.deploy.yml && -f .env ]] || fail '请先 cd 到官方部署目录'
for command in docker tar sha256sum cmp; do
  command -v "$command" >/dev/null || fail "缺少命令：$command"
done
compose=(docker compose -f docker-compose.deploy.yml)
"${compose[@]}" version >/dev/null
[[ -n "$("${compose[@]}" ps --status running -q postgres)" ]] || fail 'postgres 服务未运行；本脚本不会启动 Docker 或数据库'

validate_ids() {
  local id
  while IFS= read -r id || [[ -n "$id" ]]; do
    [[ "$id" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$ ]] || fail '技能清单含空行或不安全 ID'
  done < "$1"
}

# Every mode uses the same guarded snapshot. Expected IDs bind file backups to
# the SQL transaction; a changed selection aborts before persistent writes.
emit_sql() {
  local expected_file=${1:-}
  cat <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_temp, public;
CREATE TEMP TABLE cleanup_options ON COMMIT DROP AS
  SELECT :'apply'::boolean AS apply, :'resume'::boolean AS resume;
CREATE TEMP TABLE cleanup_expected_skills (id text PRIMARY KEY) ON COMMIT DROP;
COPY cleanup_expected_skills (id) FROM STDIN;
SQL
  if [[ -n "$expected_file" ]]; then cat -- "$expected_file"; fi
  printf '\\.\n'
  cat <<'SQL'
CREATE TEMP TABLE cleanup_migrations (version bigint PRIMARY KEY, name text, checksum text) ON COMMIT DROP;
INSERT INTO cleanup_migrations VALUES
 (105,'novel_creation','sha256:novel-creation-v105-20261114'),
 (106,'novel_skill_category','sha256:novel-skill-category-v106-20261114'),
 (107,'novel_chapter_workspace','sha256:novel-chapter-workspace-v107-20261114'),
 (108,'novel_writing_operations','sha256:novel-writing-operations-v108-20261115'),
 (109,'novel_planning','sha256:novel-planning-v109-20261115'),
 (110,'novel_reference_learning','sha256:novel-reference-learning-v110-20261115'),
 (111,'novel_reference_structure','sha256:novel-reference-structure-v111-20261115'),
 (112,'novel_story_state','sha256:novel-story-state-v112-20261115'),
 (113,'novel_chapter_audit','sha256:novel-chapter-audit-v113-20261115'),
 (114,'novel_plan_refinement','sha256:novel-plan-refinement-v114-20261115'),
 (115,'novel_chapter_refinement','sha256:novel-chapter-refinement-v115-20261115'),
 (116,'novel_plan_batches','sha256:novel-plan-batches-v116-20261115'),
 (117,'novel_chapter_batches','sha256:novel-chapter-batches-v117-20261115'),
 (118,'novel_project_import','sha256:novel-project-import-v118-20261115'),
 (119,'cloud_agent_novel_scope','sha256:cloud-agent-novel-scope-v119-20261115'),
 (120,'novel_workflows','sha256:novel-workflows-v120-20261115'),
 (121,'video_prompt_optimization_pricing','sha256:video-prompt-optimization-pricing-v121');
CREATE TEMP TABLE cleanup_tables (name text PRIMARY KEY, rows bigint) ON COMMIT DROP;
INSERT INTO cleanup_tables(name) VALUES
 ('novel_projects'),('novel_workflows'),('novel_workflow_steps'),('novel_project_import_receipts'),
 ('novel_chapters'),('novel_chapter_candidates'),('novel_chapter_batches'),('novel_chapter_versions'),
 ('novel_plan_nodes'),('novel_plan_versions'),('novel_plan_candidates'),('novel_plan_batches'),
 ('novel_reference_books'),('novel_reference_chapters'),('novel_reference_runs'),('novel_reference_entries'),
 ('novel_reference_entry_versions'),('novel_story_analyses'),('novel_story_analysis_versions'),('novel_audit_reports');
CREATE TEMP TABLE cleanup_projects (user_id text, id text, PRIMARY KEY(user_id,id)) ON COMMIT DROP;
CREATE TEMP TABLE cleanup_runs (user_id text, id text, PRIMARY KEY(user_id,id)) ON COMMIT DROP;
CREATE TEMP TABLE cleanup_carriers (user_id text, id text, PRIMARY KEY(user_id,id)) ON COMMIT DROP;
CREATE TEMP TABLE cleanup_tasks (user_id text, id text, billing_order_id text, PRIMARY KEY(user_id,id)) ON COMMIT DROP;
CREATE TEMP TABLE cleanup_roots (id text PRIMARY KEY, enabled boolean) ON COMMIT DROP;
CREATE TEMP TABLE cleanup_root_assignments (skill_id text PRIMARY KEY, root_id text) ON COMMIT DROP;
CREATE TEMP TABLE cleanup_categories (id text PRIMARY KEY) ON COMMIT DROP;
CREATE TEMP TABLE cleanup_skills (id text PRIMARY KEY, builtin boolean) ON COMMIT DROP;
CREATE TEMP TABLE cleanup_counts (kind text PRIMARY KEY, rows bigint) ON COMMIT DROP;

DO $guard$
DECLARE
  target text;
  bad bigint;
  example text;
  is_apply boolean := (SELECT apply FROM cleanup_options);
  is_resume boolean := (SELECT resume FROM cleanup_options);
BEGIN
  IF current_setting('server_version_num')::integer < 170000 THEN
    RAISE EXCEPTION '需要 PostgreSQL 17 或更新版本';
  END IF;
  IF is_apply THEN
    PERFORM pg_advisory_xact_lock(73123910420260830);
  END IF;
  IF to_regclass('public.schema_migrations') IS NULL THEN
    RAISE EXCEPTION '缺少 schema_migrations，不能确认数据库身份';
  END IF;
  IF (SELECT max(version) FROM public.schema_migrations) IS DISTINCT FROM 121::bigint THEN
    RAISE EXCEPTION '此脚本仅支持最新迁移版本恰为 121，禁止手改迁移记录';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations m JOIN cleanup_migrations e USING(version)
             WHERE m.name IS DISTINCT FROM e.name OR m.checksum IS DISTINCT FROM e.checksum) THEN
    RAISE EXCEPTION '105–121 中存在身份不符的迁移记录；请核对版本，禁止手改 checksum/name';
  END IF;
  IF is_apply THEN
    FOR target IN
      SELECT name FROM cleanup_tables
      UNION SELECT unnest(ARRAY['schema_migrations','tasks','billing_orders','cloud_agent_executions',
        'task_text_delta','task_logs','results','api_call_logs','route_attempts',
        'creation_submissions','resource_offload_jobs',
        'cloud_agent_event_records','cloud_agent_message_records','cloud_agent_pi_sessions',
        'cloud_agent_resource_leases','cloud_agent_canvas_mutations','mcp_tool_executions',
        'skills','skill_versions','skill_files','user_skill_states','skill_curation_roots',
        'skill_curation_root_assignments','skill_curation_categories','skill_curation_assignments',
        'skill_curation_settings','builtin_skill_tombstones','user_ecommerce_skills','system_settings'])
      ORDER BY 1
    LOOP
      IF to_regclass(format('public.%I',target)) IS NOT NULL THEN
        EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE',target);
      END IF;
    END LOOP;
  END IF;
  FOR target IN SELECT name FROM cleanup_tables LOOP
    IF to_regclass(format('public.%I',target)) IS NOT NULL THEN
      EXECUTE format('SELECT count(*) FROM public.%I',target) INTO bad;
      UPDATE cleanup_tables SET rows=bad WHERE name=target;
    END IF;
  END LOOP;
  IF to_regclass('public.novel_projects') IS NOT NULL THEN
    INSERT INTO cleanup_projects SELECT user_id,id FROM public.novel_projects;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
             AND table_name='cloud_agent_executions' AND column_name='novel_project_id') THEN
    INSERT INTO cleanup_runs SELECT user_id,id FROM public.cloud_agent_executions
      WHERE coalesce(novel_project_id,'') <> '';
    SELECT count(*),min(a.id) INTO bad,example FROM public.cloud_agent_executions a
      JOIN cleanup_runs r ON r.user_id=a.user_id AND r.id=a.id
      WHERE coalesce(a.status,'') NOT IN ('completed','failed','cancelled','rejected')
         OR coalesce(a.cleanup_pending,true);
    IF bad > 0 THEN RAISE EXCEPTION '有 % 个小说 Agent 尚未结束或 cleanup_pending，示例 %；请从应用正常结束并核对费用',bad,example; END IF;
  END IF;
  IF to_regclass('public.tasks') IS NULL OR to_regclass('public.billing_orders') IS NULL THEN
    RAISE EXCEPTION '缺少通用任务或账单表，无法完成安全预检';
  END IF;
  SELECT count(*),min(t.id) INTO bad,example FROM public.tasks t
    JOIN cleanup_runs r ON r.id=t.id
    WHERE t.user_id IS DISTINCT FROM r.user_id
       OR t.operation IS DISTINCT FROM 'cloud_agent' OR t.status IS DISTINCT FROM 'text_replay'
       OR coalesce(t.billing_order_id,'')<>'' OR coalesce(t.creation_submission_id,'')<>'';
  IF bad > 0 THEN RAISE EXCEPTION '有 % 个小说 Agent 根任务并非纯控制载体，示例 %；保留记录并停止清理',bad,example; END IF;
  INSERT INTO cleanup_carriers SELECT t.user_id,t.id FROM public.tasks t
    JOIN cleanup_runs r ON r.user_id=t.user_id AND r.id=t.id;
  FOR target IN SELECT unnest(ARRAY['billing_orders','results','api_call_logs','route_attempts',
      'creation_submissions','resource_offload_jobs']) LOOP
    IF to_regclass(format('public.%I',target)) IS NOT NULL THEN
      EXECUTE format('SELECT count(*),min(d.task_id) FROM public.%I d JOIN cleanup_carriers c ON c.id=d.task_id',target)
        INTO bad,example;
      IF bad > 0 THEN RAISE EXCEPTION '小说 Agent 根任务 % 仍有关联 %；保留记录并停止清理',example,target; END IF;
    END IF;
  END LOOP;
  INSERT INTO cleanup_tasks
    SELECT t.user_id,t.id,t.billing_order_id FROM public.tasks t
    WHERE EXISTS(SELECT 1 FROM cleanup_projects p WHERE p.user_id=t.user_id AND p.id=t.project_id)
       OR EXISTS(SELECT 1 FROM cleanup_runs r WHERE r.user_id=t.user_id AND (r.id=t.agent_run_id OR r.id=t.id))
       OR CASE WHEN t.input_json IS JSON OBJECT
               THEN t.input_json::jsonb #>> '{metadata,source}'
               ELSE NULL END IN ('novel','novel_planning','novel_reference','novel_story','novel_audit');
  SELECT count(*),min(t.id) INTO bad,example FROM public.tasks t
    JOIN cleanup_tasks c ON c.user_id=t.user_id AND c.id=t.id
    -- Pi root tasks remain text_replay after completion; the execution is authoritative.
    WHERE (coalesce(t.status,'') NOT IN ('succeeded','failed','cancelled')
      AND NOT (coalesce(t.operation,'')='cloud_agent' AND t.status='text_replay'
        AND EXISTS(SELECT 1 FROM public.cloud_agent_executions e
          WHERE e.user_id=t.user_id AND e.id=t.id
            AND e.status IN ('completed','failed','cancelled','rejected')
            AND e.cleanup_pending IS FALSE)))
       OR t.provider_cancel_status IN ('requested','uncertain');
  IF bad > 0 THEN RAISE EXCEPTION '有 % 个相关任务尚未结束或上游取消待核对，示例 %；不会通过 SQL 强制取消',bad,example; END IF;
  SELECT count(*),min(b.id) INTO bad,example FROM public.billing_orders b
    WHERE (EXISTS(SELECT 1 FROM cleanup_tasks t WHERE t.user_id=b.user_id AND (t.id=b.task_id OR t.billing_order_id=b.id))
        OR EXISTS(SELECT 1 FROM cleanup_runs r WHERE r.user_id=b.user_id AND r.id=b.task_id))
      AND coalesce(b.status,'') NOT IN ('settled','refunded');
  IF bad > 0 THEN RAISE EXCEPTION '有 % 个相关账单尚未结算，示例 %；先通过正常对账流程处理',bad,example; END IF;
  IF EXISTS(SELECT 1 FROM cleanup_tasks t WHERE coalesce(t.billing_order_id,'')<>''
      AND NOT EXISTS(SELECT 1 FROM public.billing_orders b WHERE b.user_id=t.user_id AND b.id=t.billing_order_id)) THEN
    RAISE EXCEPTION '相关任务存在缺失或归属不符的账单，不能证明费用已结清';
  END IF;
  IF to_regclass('public.mcp_tool_executions') IS NOT NULL THEN
    SELECT count(*),min(m.id) INTO bad,example FROM public.mcp_tool_executions m
      JOIN cleanup_runs r ON r.user_id=m.user_id AND r.id=m.run_id WHERE coalesce(m.status,'')<>'completed';
    IF bad > 0 THEN RAISE EXCEPTION '有 % 个相关 MCP 回执结果不确定，示例 %；先核对外部执行结果',bad,example; END IF;
  END IF;
  IF to_regclass('public.skill_curation_roots') IS NOT NULL THEN
    INSERT INTO cleanup_roots SELECT id,enabled FROM public.skill_curation_roots;
  END IF;
  IF to_regclass('public.skill_curation_root_assignments') IS NOT NULL THEN
    INSERT INTO cleanup_root_assignments SELECT skill_id,root_id FROM public.skill_curation_root_assignments;
  END IF;
  IF to_regclass('public.skill_curation_categories') IS NOT NULL THEN
    INSERT INTO cleanup_categories SELECT id FROM public.skill_curation_categories WHERE root_tag='novel';
  END IF;
  IF to_regclass('public.skills') IS NOT NULL THEN
    INSERT INTO cleanup_skills
      SELECT s.id,coalesce(s.source=3 OR s.source_type='builtin',false) FROM public.skills s
      WHERE s.tag='novel' OR s.id='yingce-novel-writing'
        OR (s.is_private IS FALSE
            AND coalesce((SELECT a.root_id FROM cleanup_root_assignments a WHERE a.skill_id=s.id),s.tag)='novel');
  END IF;
  IF EXISTS(SELECT 1 FROM cleanup_skills WHERE id !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$') THEN
    RAISE EXCEPTION '目标技能 ID 不满足安全目录规则，停止清理';
  END IF;
  IF EXISTS(SELECT 1 FROM cleanup_skills WHERE builtin) AND to_regclass('public.builtin_skill_tombstones') IS NULL THEN
    RAISE EXCEPTION '缺少 builtin_skill_tombstones，不能防止已删除内置技能重新同步';
  END IF;
  IF to_regclass('public.skill_versions') IS NOT NULL THEN
    IF EXISTS(SELECT 1 FROM public.skill_versions v JOIN cleanup_skills s ON s.id=v.skill_id
      WHERE coalesce(v.package_key,'')<>'' AND split_part(v.package_key,'/',1)<>s.id)
      OR EXISTS(SELECT 1 FROM public.skill_versions v JOIN cleanup_skills s ON split_part(v.package_key,'/',1)=s.id
      WHERE v.skill_id IS DISTINCT FROM s.id) THEN
      RAISE EXCEPTION '技能包存在跨技能路径引用，不能按技能目录安全删除';
    END IF;
  END IF;
  IF is_resume THEN
    IF EXISTS(SELECT 1 FROM cleanup_tables WHERE rows IS NOT NULL)
      OR EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='cloud_agent_executions'
                AND column_name IN ('novel_project_id','novel_chapter_id')) THEN
      RAISE EXCEPTION '数据库清理尚未完成，不能单独重试文件删除';
    END IF;
    IF to_regclass('public.skills') IS NOT NULL THEN
      IF EXISTS(SELECT 1 FROM public.skills s JOIN cleanup_expected_skills e ON s.id=e.id) THEN
        RAISE EXCEPTION '清单技能仍存在或已重新创建，拒绝删除文件';
      END IF;
    END IF;
    IF to_regclass('public.skill_versions') IS NOT NULL THEN
      IF EXISTS(SELECT 1 FROM public.skill_versions v JOIN cleanup_expected_skills e
                ON v.skill_id=e.id OR split_part(v.package_key,'/',1)=e.id) THEN
        RAISE EXCEPTION '清单技能目录仍被版本记录引用，拒绝删除文件';
      END IF;
    END IF;
  ELSIF is_apply AND EXISTS(
    (SELECT id FROM cleanup_skills EXCEPT SELECT id FROM cleanup_expected_skills)
    UNION ALL (SELECT id FROM cleanup_expected_skills EXCEPT SELECT id FROM cleanup_skills)) THEN
    RAISE EXCEPTION '目标技能集合与已备份清单不同，停止并重新预检备份';
  END IF;
  FOR target IN SELECT unnest(ARRAY['cloud_agent_event_records','cloud_agent_message_records',
      'cloud_agent_pi_sessions','cloud_agent_resource_leases','cloud_agent_canvas_mutations','mcp_tool_executions']) LOOP
    IF to_regclass(format('public.%I',target)) IS NOT NULL THEN
      EXECUTE format('SELECT count(*) FROM public.%I d JOIN cleanup_runs r ON d.user_id=r.user_id AND d.run_id=r.id',target) INTO bad;
      INSERT INTO cleanup_counts VALUES(target,bad);
    END IF;
  END LOOP;
END;
$guard$;

\if :ids_only
SELECT id FROM cleanup_skills ORDER BY id;
\else
SELECT json_build_object('kind','migration','version',m.version,'name',m.name,'checksum',m.checksum)
  FROM public.schema_migrations m WHERE version BETWEEN 105 AND 121 ORDER BY version;
SELECT json_build_object('kind','novel_table','table',name,'rows',rows) FROM cleanup_tables ORDER BY name;
SELECT json_build_object('kind','project','userId',user_id,'id',id) FROM cleanup_projects ORDER BY user_id,id;
SELECT json_build_object('kind','agent_run','userId',user_id,'id',id) FROM cleanup_runs ORDER BY user_id,id;
SELECT json_build_object('kind','removed_agent_carrier','userId',user_id,'id',id) FROM cleanup_carriers ORDER BY user_id,id;
SELECT json_build_object('kind','retained_task','userId',t.user_id,'id',t.id) FROM cleanup_tasks t
  WHERE NOT EXISTS(SELECT 1 FROM cleanup_carriers c WHERE c.user_id=t.user_id AND c.id=t.id) ORDER BY t.user_id,t.id;
SELECT json_build_object('kind','skill','id',id,'builtin',builtin) FROM cleanup_skills ORDER BY id;
SELECT json_build_object('kind','agent_dependency','table',kind,'rows',rows) FROM cleanup_counts ORDER BY kind;
\endif

\if :apply
DO $cleanup$
DECLARE
  target text;
  drop_list text;
  changed boolean := EXISTS(SELECT 1 FROM cleanup_skills) OR EXISTS(SELECT 1 FROM cleanup_categories)
    OR EXISTS(SELECT 1 FROM cleanup_roots WHERE id='novel') OR EXISTS(SELECT 1 FROM cleanup_root_assignments WHERE root_id='novel');
BEGIN
  IF (SELECT resume FROM cleanup_options) THEN RETURN; END IF;
  IF to_regclass('public.builtin_skill_tombstones') IS NOT NULL THEN
    INSERT INTO public.builtin_skill_tombstones(skill_id,deleted_by,deleted_at)
      SELECT id,'novel-cleanup',now() FROM cleanup_skills WHERE builtin ON CONFLICT(skill_id) DO NOTHING;
  END IF;
  IF to_regclass('public.skill_curation_assignments') IS NOT NULL THEN
    DELETE FROM public.skill_curation_assignments WHERE skill_id IN(SELECT id FROM cleanup_skills)
      OR category_id IN(SELECT id FROM cleanup_categories);
  END IF;
  IF to_regclass('public.skill_curation_root_assignments') IS NOT NULL THEN
    DELETE FROM public.skill_curation_root_assignments WHERE skill_id IN(SELECT id FROM cleanup_skills) OR root_id='novel';
  END IF;
  FOR target IN SELECT unnest(ARRAY['user_skill_states','user_ecommerce_skills']) LOOP
    IF to_regclass(format('public.%I',target)) IS NOT NULL THEN
      EXECUTE format('DELETE FROM public.%I WHERE skill_id IN(SELECT id FROM cleanup_skills)',target);
    END IF;
  END LOOP;
  IF to_regclass('public.skill_files') IS NOT NULL AND to_regclass('public.skill_versions') IS NOT NULL THEN
    DELETE FROM public.skill_files WHERE skill_version_id IN(SELECT v.id FROM public.skill_versions v JOIN cleanup_skills s ON s.id=v.skill_id);
  END IF;
  IF to_regclass('public.skill_versions') IS NOT NULL THEN
    DELETE FROM public.skill_versions WHERE skill_id IN(SELECT id FROM cleanup_skills);
  END IF;
  IF to_regclass('public.skills') IS NOT NULL THEN
    DELETE FROM public.skills WHERE id IN(SELECT id FROM cleanup_skills);
  END IF;
  IF to_regclass('public.skill_curation_categories') IS NOT NULL THEN
    DELETE FROM public.skill_curation_categories WHERE id IN(SELECT id FROM cleanup_categories);
  END IF;
  IF to_regclass('public.skill_curation_roots') IS NOT NULL THEN
    DELETE FROM public.skill_curation_roots WHERE id='novel';
  END IF;
  IF changed AND to_regclass('public.skill_curation_settings') IS NOT NULL THEN
    UPDATE public.skill_curation_settings SET revision=revision+1 WHERE id=1;
  END IF;
  FOR target IN SELECT kind FROM cleanup_counts LOOP
    EXECUTE format('DELETE FROM public.%I d USING cleanup_runs r WHERE d.user_id=r.user_id AND d.run_id=r.id',target);
  END LOOP;
  FOR target IN SELECT unnest(ARRAY['task_text_delta','task_logs']) LOOP
    IF to_regclass(format('public.%I',target)) IS NOT NULL THEN
      EXECUTE format('DELETE FROM public.%I d USING cleanup_carriers c WHERE d.user_id=c.user_id AND d.task_id=c.id',target);
    END IF;
  END LOOP;
  -- Keeping these roots would let CloudAgentRoots recreate the deleted executions.
  DELETE FROM public.tasks t USING cleanup_carriers c WHERE t.user_id=c.user_id AND t.id=c.id;
  IF to_regclass('public.cloud_agent_executions') IS NOT NULL THEN
    DELETE FROM public.cloud_agent_executions a USING cleanup_runs r WHERE a.user_id=r.user_id AND a.id=r.id;
    DROP INDEX IF EXISTS public.idx_cloud_agent_novel_history;
    ALTER TABLE public.cloud_agent_executions DROP COLUMN IF EXISTS novel_project_id, DROP COLUMN IF EXISTS novel_chapter_id;
  END IF;
  SELECT string_agg(format('public.%I',name),', ' ORDER BY name) INTO drop_list FROM cleanup_tables WHERE rows IS NOT NULL;
  IF drop_list IS NOT NULL THEN EXECUTE 'DROP TABLE ' || drop_list; END IF;
  IF to_regclass('public.system_settings') IS NOT NULL THEN
    UPDATE public.system_settings
      SET value_json=CASE WHEN value_json IS JSON OBJECT THEN (value_json::jsonb-'novelEnabled')::text ELSE value_json END
      WHERE key='feature_availability' AND CASE WHEN value_json IS JSON OBJECT
        THEN jsonb_typeof(value_json::jsonb->'novelEnabled')='boolean' ELSE false END;
  END IF;
END;
$cleanup$;
COMMIT;
\else
ROLLBACK;
\endif
SQL
}

run_sql() {
  local apply=$1 ids_only=$2 resume=$3 expected_file=${4:-}
  emit_sql "$expected_file" | "${compose[@]}" exec -T postgres sh -ceu \
    'exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' sh \
    -v "apply=$apply" -v "ids_only=$ids_only" -v "resume=$resume"
}

require_stopped() {
  [[ -z "$("${compose[@]}" ps --status running -q web backend yingce-agent migrate)" ]] || fail '应用服务被重新启动，停止清理并检查升级器/其他运维进程'
}

stop_services() {
  stopped=true
  "${compose[@]}" stop web
  "${compose[@]}" stop -t 600 backend
  "${compose[@]}" stop -t 600 yingce-agent migrate
  require_stopped
}

# The helper never starts the backend executable. IDs are stdin data, not shell
# source; /data and every top-level package path must resolve without symlinks.
package_files() {
  local action=$1 ids=$2
  "${compose[@]}" run --rm -T --no-deps --pull never --entrypoint sh backend -ceu '
    action=$1
    cd /data
    test "$(pwd -P)" = /data || { echo "Unexpected data mount" >&2; exit 1; }
    test ! -L skill-packages || { echo "skill-packages is a symlink" >&2; exit 1; }
    listing=$(mktemp)
    trap '\''rm -f -- "$listing"'\'' EXIT
    while IFS= read -r id || test -n "$id"; do
      case "$id" in ""|*[!A-Za-z0-9_-]*) echo "Unsafe skill ID" >&2; exit 1;; esac
      path="skill-packages/$id"
      test ! -L "$path" || { echo "Package path is a symlink: $id" >&2; exit 1; }
      if test -e "$path"; then
        test -d "$path" || { echo "Package path is not a directory: $id" >&2; exit 1; }
        printf "%s\n" "$path" >> "$listing"
      fi
    done
    case "$action" in
      backup) tar -cf - -T "$listing" ;;
      remove)
        while IFS= read -r path; do
          rm -rf -- "$path"
          test ! -e "$path" && test ! -L "$path" || exit 1
        done < "$listing"
        ;;
      *) exit 1 ;;
    esac
  ' sh "$action" < "$ids"
}

if [[ -n "$resume_dir" ]]; then
  [[ -d "$resume_dir" ]] || fail '备份目录不存在'
  backup_dir=$(cd -- "$resume_dir" && pwd -P)
  for item in postgres.dump skill-packages.tar scope.jsonl skills.txt SHA256SUMS; do
    [[ -f "$backup_dir/$item" && ! -L "$backup_dir/$item" ]] || fail "缺少原备份文件或文件为软链接：$item"
  done
  (cd -- "$backup_dir" && sha256sum postgres.dump skill-packages.tar scope.jsonl skills.txt | cmp -s - SHA256SUMS) || fail '原备份或精确清单校验失败'
  validate_ids "$backup_dir/skills.txt"
  run_sql false false true "$backup_dir/skills.txt"
  if [[ "$mode" == dry-run ]]; then
    printf '文件恢复预检通过；尚未停服务或删除目录。清单：%s/skills.txt\n' "$backup_dir"
    exit 0
  fi
  stop_services
  run_sql false false true "$backup_dir/skills.txt"
  database_committed=true
else
  run_sql false false false
  if [[ "$mode" == dry-run ]]; then
    printf '预检通过；事务已回滚，尚未停服务或修改数据。确认范围后使用 --apply。\n'
    exit 0
  fi
  stop_services
  backup_dir="$PWD/backups/novel-cleanup-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  mkdir -p -- "$PWD/backups"
  mkdir -m 700 -- "$backup_dir"
  run_sql false false false > "$backup_dir/scope.jsonl"
  run_sql false true false > "$backup_dir/skills.txt"
  validate_ids "$backup_dir/skills.txt"
  "${compose[@]}" exec -T postgres sh -ceu \
    'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' </dev/null > "$backup_dir/postgres.dump"
  [[ -s "$backup_dir/postgres.dump" ]] || fail '数据库备份为空'
  "${compose[@]}" exec -T postgres pg_restore --list < "$backup_dir/postgres.dump" > /dev/null
  package_files backup "$backup_dir/skills.txt" > "$backup_dir/skill-packages.tar"
  tar -tf "$backup_dir/skill-packages.tar" > /dev/null
  (cd -- "$backup_dir" && sha256sum postgres.dump skill-packages.tar scope.jsonl skills.txt > SHA256SUMS)
  require_stopped
  run_sql true false false "$backup_dir/skills.txt" > "$backup_dir/applied-scope.jsonl"
  database_committed=true
fi

require_stopped
package_files remove "$backup_dir/skills.txt"
printf '完成：小说数据库对象及精确技能包目录已清理。备份：%s\n' "$backup_dir"
printf '%s\n' '服务保持停止。先切换到已移除小说模块的镜像版本，再执行：' \
  'docker compose -f docker-compose.deploy.yml up -d'
