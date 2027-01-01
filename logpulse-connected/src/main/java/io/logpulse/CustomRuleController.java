package io.logpulse;

import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/rules")
class CustomRuleController {
    private final Domain.Scope scope;
    private final CustomRuleService rules;

    CustomRuleController(LogSource source, CustomRuleService rules) {
        this.scope = source.scope();
        this.rules = rules;
    }

    @GetMapping
    public List<CustomRuleService.Rule> list() {
        return rules.list(scope);
    }

    @PostMapping
    public CustomRuleService.Rule save(@RequestBody CustomRuleService.RuleRequest request) {
        try {
            return rules.upsert(scope, request);
        } catch (IllegalArgumentException ex) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, ex.getMessage());
        }
    }

    @PostMapping("/{id}/delete")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void delete(@PathVariable long id) {
        if (!rules.delete(scope, id)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
    }
}
