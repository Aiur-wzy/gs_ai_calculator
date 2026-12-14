"""Narrow source review for the readable 7.3.50 schema, never a global alias."""
from genshin_db.runtime_catalog import fingerprint, resolve_pointer
from genshin_runtime.normalization import Profile, verify_receipt

BASE = "770b88c8baccce9ff8923f5fbc95978671342232"
TARGET = "4919a2dd6159828a24b9b9f82e60eac1fee29245"
QUILL = {
    0: ("894683bfe3aa9d1ded7efb3986e286f0d2d3c17ca10ff86b236fad1451030884",
        "/onAbilityStart/0/successActions/0"),
    1: ("beab5dc4865a4157f6ed42b7249ef24ec032b8ce4fabc83195d212e570043ef9",
        "/onAbilityStart/13/attackEvent"),
}


def applies(old, new):
    return (old["upstream_commit"], new["upstream_commit"]) == (BASE, TARGET)


def equipment_rules(name):
    rules = {"fields": {"GNJKOJOFIBJ": "LKLPDIMKLKI", "HFJLMOLDCEN": "IAKPBCLBNKF",
                        "JEPAGEOLHAB": "CLGIKOPIKBC"}, "types": {}}
    if name == "target_state":
        # Last two branches remain excluded, with exactly their old payloads.
        rules.update(types={"OFLMGIAJAEN": "MDCFKDGKJOL"},
                     raw_modifiers="modifiers", raw_mixins="modifierMixins")
    return rules


def canonical_node(bundle, rules, kind):
    commit = bundle["source"]["upstream_commit"]
    base = verify_receipt(bundle["normalization"], commit=commit)
    profile = Profile("equipment-review", (commit,), {**base.fields, **rules["fields"]},
                      {**base.types, **rules["types"]})
    if kind == "ability":
        value = profile.normalize(bundle["abilities"][0]["payload"], kind="ability")
    else:
        value = profile.normalize(bundle["talent"]["operations"], kind="talent_config")
    return fingerprint(value)


def rebind_sequence(profile, before, after):
    # The two switch mixins select 10162 then 10163. Switch3To0 removes
    # Switch2To3 and clears the counter. Pin the entire parent, incl. resets.
    parent = "/1/Default"
    if (fingerprint(resolve_pointer(before, parent)) !=
            "3367f758ced9c3c3b169dac416cc05cf78a3cef6dce87addab222852c880bcf7" or
            fingerprint(resolve_pointer(after, parent)) !=
            "9a594979e92586fc2688c07bc1d7c790e2cc313571fa70accd74045ec63ea411"):
        raise ValueError("迪卢克连段的完整父节点与 7.3.50 复核记录不同")
    profile["ability_source"]["duration_field"] = "duration"
    for stage in profile["stages"]:
        key = "terminal_modifier_pointer" if stage["stage"] == 3 else "continuation_modifier_pointer"
        stage[key] = stage[key].replace("/PGMKHCKJIKM/", "/modifiers/")
        if stage["stage"] < 3:
            stage["continuation_window"] = resolve_pointer(after, stage[key])["duration"]
