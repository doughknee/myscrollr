"""Fail closed if a production manifest widens secrets or runtime permissions."""
from pathlib import Path
import os
import subprocess
import tempfile
import yaml

root = Path(__file__).resolve().parent.parent
allowed = {
    "finance-service": {"DATABASE_URL", "TWELVEDATA_API_KEY", "ENVIRONMENT", "GIT_SHA"},
    "sports-service": {"DATABASE_URL", "API_SPORTS_KEY", "ENVIRONMENT", "GIT_SHA"},
    "rss-service": {"DATABASE_URL", "ENVIRONMENT", "GIT_SHA"},
    "website": set(),
}
for name in ["core-api", *allowed]:
    doc = next(yaml.safe_load_all((root / "k8s" / (name + ".yaml")).read_text()))
    pod = doc["spec"]["template"]["spec"]
    assert pod["automountServiceAccountToken"] is False, name
    assert pod["imagePullSecrets"] == [{"name": "ghcr-pull-secret"}, {"name": "scrollr"}], name
    assert pod["securityContext"]["runAsNonRoot"] is True, name
    assert pod["securityContext"]["runAsUser"] > 0, name
    assert pod["securityContext"]["seccompProfile"]["type"] == "RuntimeDefault", name
    container = pod["containers"][0]
    security = container["securityContext"]
    assert security["allowPrivilegeEscalation"] is False, name
    assert security["readOnlyRootFilesystem"] is True, name
    assert security["capabilities"] == {"drop": ["ALL"]}, name
    assert all("secretRef" not in entry for entry in container.get("envFrom", [])), name
    keys = {entry["valueFrom"]["secretKeyRef"]["key"] for entry in container.get("env", [])
            if "secretKeyRef" in entry.get("valueFrom", {})}
    if name in allowed:
        assert keys == allowed[name], (name, keys)
    else:
        assert not keys & {"API_SPORTS_KEY", "TWELVEDATA_API_KEY", "GITHUB_APP_WEBHOOK_SECRET", "RESEND_WEBHOOK_SECRET"}
        assert {"DATABASE_URL", "REDIS_URL", "LOGTO_M2M_APP_ID", "LOGTO_M2M_APP_SECRET", "LOGTO_WEB_APP_ID",
                "LOGTO_EXTENSION_APP_ID", "OSTICKET_API_KEY", "SCROLLR_WEBHOOK_SECRET", "STRIPE_SECRET_KEY",
                "STRIPE_WEBHOOK_SECRET", "SUPPORT_APPROVAL_HMAC_SECRET", "SENTRY_USER_SALT", "GIT_SHA"} <= keys
    for volume in pod["volumes"]:
        assert set(volume) == {"name", "emptyDir"}, name
        assert volume["emptyDir"]["sizeLimit"], name
    expected_paths = {"/tmp", "/var/cache/nginx", "/var/run"} if name == "website" else {"/tmp"}
    assert {entry["mountPath"] for entry in container["volumeMounts"]} == expected_paths, name

workflow = yaml.safe_load((root / ".github/workflows/deploy.yml").read_text())
deploy = workflow["jobs"]["deploy"]
assert deploy["concurrency"] == {"group": "scrollr-production-deploy", "cancel-in-progress": False}
steps = deploy["steps"]
grant = next(i for i, step in enumerate(steps) if "doks-firewall.py grant" in step.get("run", ""))
configure = next(i for i, step in enumerate(steps) if "kubeconfig save" in step.get("run", ""))
assert grant < configure
assert steps[-1]["if"] == "always()"
assert "doks-firewall.py revoke" in steps[-1]["run"]
assert any('"path":"/spec/template"' in step.get("run", "") for step in steps)
rollback = next(step for step in steps if step.get("name", "").startswith("Restore pod templates"))
assert "steps.rollout.outcome" in rollback["if"] and "steps.smoke.outcome" in rollback["if"]
assert "--patch-file=" in rollback["run"]
rollout = next(step for step in steps if step.get("id") == "rollout")["run"]
# Execute the real rollout shell with a fake cluster, including config-only and
# non-template spec changes. Both must reload env; a new template must roll once.
with tempfile.TemporaryDirectory() as directory:
    work = Path(directory)
    pins = work / "pins"
    # Exercise mixed-registry rollout/rollback (previous DOCR pins -> new GHCR manifests).
    pins.write_text("\n".join(name + "=registry.digitalocean.com/scrollr/" + name + ":sha-previous"
                              for name in ["core-api", *allowed]) + "\n")
    source = rollout.replace("/tmp/live-images.env", pins.as_posix())
    source = source.replace("${{ needs.detect-changes.outputs.image-tag }}", "sha-candidate")
    source = source.replace("${{ needs.detect-changes.outputs.k8s }}", "true")
    for name in ["core-api", *allowed]:
        source = source.replace("${{ needs.detect-changes.outputs." + name + " }}", "false")
    mock = r'''
set -euo pipefail
kubectl() {
  if [ "$1" = get ]; then
    case "$*" in
      *spec.template*)
        if [ "$MODE" = changed ]; then cat "$TESTDIR/count"; else echo stable-template; fi ;;
      *) echo "unexpected get: $*" >&2; return 1 ;;
    esac
  elif [ "$1" = apply ]; then
    body=$(cat)
    if echo "$body" | grep -q ':latest'; then return 1; fi
    echo $(( $(cat "$TESTDIR/count") + 1 )) > "$TESTDIR/count"
  elif [ "$1 $2" = 'rollout restart' ]; then
    echo restart >> "$TESTDIR/restarts"
  elif [ "$1 $2" != 'rollout status' ]; then
    echo "unexpected mutation: $*" >&2; return 1
  fi
}
'''
    bash = "C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else "bash"
    for mode in ["unchanged", "changed"]:
        (work / "count").write_text("0")
        (work / "restarts").write_text("")
        subprocess.run([bash, "-c", mock + source], cwd=root, check=True,
                       env={**os.environ, "MODE": mode, "TESTDIR": work.as_posix(),
                            "REGISTRY": "ghcr.io/doughknee/scrollr"})
        count = len((work / "restarts").read_text().splitlines())
        assert count == (5 if mode == "unchanged" else 0), (mode, count)

    # Verify mixed-registry rollout (DOCR -> GHCR) + rollback back to DOCR templates.
    templates_dir = work / "templates"
    templates_dir.mkdir()
    smoke_script = work / "scripts" / "smoke" / "production-readiness.sh"
    smoke_script.parent.mkdir(parents=True)
    smoke_script.write_text("#!/usr/bin/env bash\nexit 0\n")
    smoke_script.chmod(0o755)

    services = ["core-api", *allowed]
    for name in services:
        (templates_dir / f"{name}.json").write_text(
            f'[{{"op":"replace","path":"/spec/template","value":{{"image":"registry.digitalocean.com/scrollr/{name}:sha-previous"}}}}]'
        )

    rollout_ghcr = rollout.replace("/tmp/live-images.env", pins.as_posix())
    rollout_ghcr = rollout_ghcr.replace("${{ needs.detect-changes.outputs.image-tag }}", "sha-candidate")
    rollout_ghcr = rollout_ghcr.replace("${{ needs.detect-changes.outputs.k8s }}", "true")
    for name in services:
        rollout_ghcr = rollout_ghcr.replace("${{ needs.detect-changes.outputs." + name + " }}", "true")

    rollout_mock = r'''
set -euo pipefail
kubectl() {
  if [ "$1" = get ]; then
    wc -l < "$TESTDIR/applied"
  elif [ "$1" = apply ]; then
    body=$(cat)
    if echo "$body" | grep -q ':latest'; then return 1; fi
    if ! echo "$body" | grep -q 'ghcr.io/doughknee/scrollr/.*:sha-candidate'; then return 1; fi
    if ! echo "$body" | grep -q 'ghcr-pull-secret' || ! echo "$body" | grep -q 'scrollr'; then return 1; fi
    echo applied >> "$TESTDIR/applied"
  elif [ "$1 $2" != 'rollout status' ]; then
    echo "unexpected mutation: $*" >&2; return 1
  fi
}
'''
    (work / "applied").write_text("")
    subprocess.run([bash, "-c", rollout_mock + rollout_ghcr], cwd=root, check=True,
                   env={**os.environ, "TESTDIR": work.as_posix(), "REGISTRY": "ghcr.io/doughknee/scrollr"})
    assert len((work / "applied").read_text().splitlines()) == 5

    rollback_source = rollback["run"].replace("/tmp/live-images.env", pins.as_posix())
    rollback_source = rollback_source.replace("/tmp/live-templates", templates_dir.as_posix())
    rollback_mock = r'''
set -euo pipefail
cd "$TESTDIR"
kubectl() {
  if [ "$1" = patch ]; then
    for arg in "$@"; do
      case "$arg" in
        --patch-file=*)
          patch_file="${arg#--patch-file=}"
          grep -q 'registry.digitalocean.com/scrollr/' "$patch_file" || return 1
          cat "$patch_file" >> "$TESTDIR/patched"
          echo "" >> "$TESTDIR/patched"
          ;;
      esac
    done
  elif [ "$1 $2" = 'rollout status' ]; then
    echo "$3" >> "$TESTDIR/rolled_back"
  else
    echo "unexpected rollback cmd: $*" >&2; return 1
  fi
}
'''
    (work / "patched").write_text("")
    (work / "rolled_back").write_text("")
    rb_res = subprocess.run([bash, "-c", rollback_mock + rollback_source], cwd=root,
                            env={**os.environ, "TESTDIR": work.as_posix()})
    assert rb_res.returncode == 1, rb_res.returncode
    patched_lines = (work / "patched").read_text().splitlines()
    rolled_back = (work / "rolled_back").read_text().splitlines()
    assert len(patched_lines) == 5, patched_lines
    for name in services:
        assert any(f"registry.digitalocean.com/scrollr/{name}:sha-previous" in line for line in patched_lines), name
        assert f"deployment/{name}" in rolled_back, name

for job_name in ["support-backfill", "support-regen"]:
    job_doc = next(yaml.safe_load_all((root / "k8s" / "jobs" / f"{job_name}.yaml").read_text()))
    assert job_doc["spec"]["template"]["spec"]["imagePullSecrets"] == [
        {"name": "ghcr-pull-secret"},
        {"name": "scrollr"},
    ], job_name

print("Five workload boundaries, deployment ordering, cleanup and full-template rollback verified")
