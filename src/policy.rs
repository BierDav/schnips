use super::*;
use regex::Regex;
use url::{Host, Url};

#[derive(Deserialize, sqlx::FromRow)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub name: String,
    pub kind: String,
    pub host: Option<String>,
    pub pattern: Option<String>,
    pub schema: Option<Value>,
    pub app_uri: Option<String>,
    pub max_ttl: i32,
    pub single_use: bool,
}

pub fn name(s: &str) -> Result<()> {
    if s.trim().is_empty() || s.chars().count() > 80 || s.chars().any(char::is_control) {
        Err(invalid("Use a name of 1–80 printable characters"))
    } else {
        Ok(())
    }
}

fn schema_supported(value: &Value) -> bool {
    match value {
        Value::Object(o) => o.iter().all(|(k, v)| {
            !matches!(k.as_str(), "$ref" | "$recursiveRef" | "$dynamicRef") && schema_supported(v)
        }),
        Value::Array(a) => a.iter().all(schema_supported),
        _ => true,
    }
}
impl Policy {
    pub fn validate(&self) -> Result<()> {
        name(&self.name)?;
        if !(60..=31536000).contains(&self.max_ttl) {
            return Err(invalid("Maximum lifetime must be 60–31536000 seconds"));
        }
        match self.kind.as_str() {
            "redirect" if !self.single_use && self.app_uri.is_none() && self.schema.is_none() => {
                let host = self.host.as_deref().unwrap_or_default();
                if !matches!(Host::parse(host), Ok(Host::Domain(d)) if d==host && d.len()<=253 && d.split('.').all(|part| !part.is_empty() && part.len()<=63 && !part.starts_with('-') && !part.ends_with('-') && part.bytes().all(|c|c.is_ascii_alphanumeric()||c==b'-')))
                {
                    return Err(invalid("Provide a lowercase DNS host without a port"));
                }
                self.regex()?;
            }
            "payload" if self.single_use && self.host.is_none() && self.pattern.is_none() => {
                // Only an app scheme and a simple, fixed route. Never interpolate JSON.
                let uri = self.app_uri.as_deref().unwrap_or_default();
                if uri.len() > 160
                    || !Regex::new(r"^[a-z][a-z0-9+.-]{1,39}://[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*$")
                        .unwrap()
                        .is_match(uri)
                    || matches!(
                        uri.split(':').next(),
                        Some(
                            "javascript"
                                | "data"
                                | "vbscript"
                                | "file"
                                | "intent"
                                | "http"
                                | "https"
                                | "blob"
                                | "ftp"
                                | "about"
                                | "content"
                                | "chrome"
                                | "mailto"
                                | "tel"
                                | "sms"
                        )
                    )
                {
                    return Err(invalid(
                        "Use a custom app URI like shopme://pair without parameters",
                    ));
                }
                self.validator()?;
            }
            _ => {
                return Err(invalid(
                    "Redirects are reusable and payloads must be single-use",
                ));
            }
        }
        Ok(())
    }
    fn regex(&self) -> Result<Regex> {
        let pattern = self
            .pattern
            .as_deref()
            .filter(|s| !s.is_empty() && s.len() <= 2048)
            .ok_or(invalid("Provide a destination pattern up to 2048 bytes"))?;
        Regex::new(&format!(r"\A(?:{pattern})\z"))
            .map_err(|_| invalid("Invalid destination pattern"))
    }
    pub fn destination(&self, raw: &str) -> Result<String> {
        let err = invalid("Destination outside this policy");
        if raw.len() > 4096 || raw.contains('\\') || raw.chars().any(char::is_control) {
            return Err(err);
        }
        let url = Url::parse(raw).map_err(|_| invalid("Invalid URL"))?;
        if url.scheme() != "https"
            || url.host_str() != self.host.as_deref()
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || !self.regex()?.is_match(url.as_str())
        {
            return Err(err);
        }
        Ok(url.into())
    }
    pub fn validator(&self) -> Result<jsonschema::Validator> {
        let schema = self
            .schema
            .as_ref()
            .filter(|v| v.is_object() && schema_supported(v))
            .ok_or(invalid("Use an inline JSON Schema without references"))?;
        jsonschema::options()
            .with_pattern_options(jsonschema::PatternOptions::regex())
            .build(schema)
            .map_err(|_| invalid("Invalid JSON Schema"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_host_and_entire_url() {
        let p:Policy=serde_json::from_value(json!({"name":"Example","kind":"redirect","host":"docs.example.org","pattern":r"https://docs\.example\.org/docs/[a-z]+","max_ttl":3600,"single_use":false})).unwrap();
        p.validate().unwrap();
        assert!(
            p.destination("https://DOCS.example.org/docs/manual")
                .is_ok()
        );
        for url in [
            "https://docs.example.org:8443/docs/x",
            "https://u@docs.example.org/docs/a",
            "https://docs.example.org.evil.test/docs/a",
            "https://docs.example.org/docs/a?q=x",
            "https://docs.example.org/docs/../x",
            "https://docs.example.org/docs/a#frag",
        ] {
            assert!(p.destination(url).is_err())
        }
    }
    #[test]
    fn reject_unsafe_handoff() {
        let mut p:Policy=serde_json::from_value(json!({"name":"App","kind":"payload","schema":{"type":"object"},"app_uri":"shopme://pair","max_ttl":120,"single_use":true})).unwrap();
        p.validate().unwrap();
        for uri in [
            "javascript://pair",
            "intent://x",
            "file://local",
            "shopme://x?redirect=evil",
            "shopme://x\"",
        ] {
            p.app_uri = Some(uri.into());
            assert!(p.validate().is_err())
        }
    }
}
