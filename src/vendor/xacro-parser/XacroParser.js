// Vendored from xacro-parser@0.3.11 (src/XacroParser.js) with local patches
// applied to support ROS-flavoured xacro constructs that the upstream parser
// rejects (object property substitution, etc.). See applyXacroCompatibilityRewrites
// in ../../core/xacro.ts for text-level rewrites that complement these patches.
import {
    getUrlBase,
    removeEndCommentsFromArray,
    isOperator,
    isString,
    isNumber,
    normalizeExpression,
    tokenize,
    mergePropertySets,
    createNewPropertyScope,
    PARENT_SCOPE,
} from 'xacro-parser/src/utils.js';
import { ExpressionParser } from 'xacro-parser/src/ExpressionParser.js';

// Local patch: the parser runs on the browser DOM and on @xmldom/xmldom (the
// VS Code host and the tests). xmldom has no `children`, its node lists are
// not iterable, and text nodes have `childNodes === null`, so walk lists by
// index and filter elements ourselves.
function nodeList(list) {
    const result = [];
    if (!list) {
        return result;
    }
    for (let i = 0, l = list.length; i < l; i++) {
        result.push(list[i]);
    }
    return result;
}

function elementChildren(node) {
    return nodeList(node.childNodes).filter(child => child.nodeType === 1);
}

// Replaces upstream utils' getElementsWithName, which reads `children`.
function getElementsWithName(node, name, res = []) {
    if (node.tagName === name) {
        res.push(node);
    }
    for (const child of elementChildren(node)) {
        getElementsWithName(child, name, res);
    }
    return res;
}

// Replaces upstream utils' deepClone, which reads `childNodes.length` of text
// nodes. Deep clone a node without the macro or property tags.
function deepClone(node, stripPropsMacros) {
    const cloned = node.cloneNode();
    for (const child of nodeList(node.childNodes)) {
        const tagName = child.tagName;
        if (!stripPropsMacros || (tagName !== 'xacro:property' && tagName !== 'xacro:macro')) {
            cloned.appendChild(deepClone(child, stripPropsMacros));
        }
    }
    return cloned;
}

// Local patch: guards against inputs that would otherwise never finish.
// Python xacro also stops at these, so well-formed files are unaffected.
const MAX_MACRO_DEPTH = 200;

// Local patch: DOMParser reports bad XML by returning a document with a
// <parsererror> element (or no root) instead of throwing. Without this check
// the error text was spliced into the robot as if it were content.
function assertParsedXml(doc, label) {
    const root = doc && doc.documentElement;
    const errorNode = root && (root.tagName === 'parsererror' ? root : doc.getElementsByTagName('parsererror')[0]);
    if (!root || errorNode) {
        const detail = errorNode ? errorNode.textContent.trim().split('\n')[0] : 'the file is empty or has no root element';
        throw new Error(`XacroParser: ${ label } is not valid XML: ${ detail }`);
    }
    return doc;
}

// Collapse `.` and `..` segments so `a/../b.xacro` and `b.xacro` compare equal
// when detecting include cycles.
function normalizeIncludePath(filePath) {
    const absolute = /^[/\\]/.test(filePath);
    const parts = [];
    for (const part of filePath.split(/[/\\]+/)) {
        if (part === '' || part === '.') continue;
        if (part === '..' && parts.length > 0 && parts[parts.length - 1] !== '..') {
            parts.pop();
        } else {
            parts.push(part);
        }
    }
    return (absolute ? '/' : '') + parts.join('/');
}

export class XacroParser {

    constructor() {
        this.inOrder = true;
        this.requirePrefix = true;
        this.localProperties = true;
        this.rospackCommands = {};
        this.arguments = {};
        this.expressionParser = new ExpressionParser();
        this.workingPath = '';
        // Optional DOMParser injection — when set, used in place of the
        // global `DOMParser`. Lets hosts (Node + xmldom, browser native) pass
        // their own parser without mutating globalThis.
        this.domParser = null;
    }

    _createDomParser() {
        if (this.domParser) {
            return new this.domParser();
        }
        if (typeof DOMParser !== 'undefined') {
            return new DOMParser();
        }
        throw new Error('XacroParser: no DOMParser available. Set parser.domParser before calling parse().');
    }

    async getFileContents(path) {
        throw new Error('XacroParser: getFileContents() not implemented.');
    }

    async parse(data) {

        /* Evaluation */
        // Evaluate expressions and rospack commands in attribute text
        // TODO: expressions can basically be any python expression
        function evaluateAttribute(str, properties, finalValue = false) {

            // recursively unpack parameters
            function unpackParams(str, properties) {

                // if we're unpacking something that's already a number or object then just return
                if (typeof str !== 'string') {
                    return str;
                }

                // process all of the ${} and $() expressions
                const tokens = str.split(/(\$?\$\([^)]+\))|(\$?\${[^}]+})/g).filter(t => !!t);
                const res = tokens.map(match => {
                    // skip tokens that shouldn't be evaluated
                    if (!/^\$[{(].+/.test(match)) {
                        return match;
                    }

                    // if we encounter an escaped $$ then return early
                    if (/^\$\$/.test(match)) {
                        return match;
                    }

                    const isRospackCommand = /^\$\(/.test(match);
                    let contents = match.substring(2, match.length - 1);
                    contents = unpackParams(contents, properties);

                    // replace the dictionary accessor with a function call in place
                    const isDictionaryAccessor = /\[.+\]$/.test(contents);
                    if (isDictionaryAccessor) {
                        // PATCH: the prefix is either a bare identifier or an
                        // identifier-call like `load_yaml(config_file)`. Restricting
                        // the prefix this way prevents leading unary operators (`-`)
                        // from being swallowed into __read_property__'s first arg.
                        contents = contents.replace(/([A-Za-z_]\w*(?:\([^()]*\))?)(\[[^[]+\])+/g, (match, ...args) => {
                            const splits = match.split(/[[\]]+/g);
                            splits.pop();
                            return `__read_property__( ${ splits.join(',') } )`;
                        });
                    }

                    if (isRospackCommand) {
                        const command = unpackParams(contents, properties);
                        const tokens = command.split(/\s+/g);
                        const stem = tokens.shift();

                        try {
                            return handleRospackCommand(stem, ...tokens);
                        } catch (e) {
                            throw new Error(`XacroParser: Cannot run rospack command "${ contents }".\n` + e.message);
                        }
                    } else {
                        if (stack.includes(contents)) {
                            throw new Error(
                                `XacroParser: Cannot evaluate infinitely recursive expression: ${
                                    stack.join(' > ')
                                } > ${
                                    contents
                                }`,
                            );
                        }

                        stack.push(contents);

                        // PATCH: track identifiers that resolve to non-primitive values
                        // (YAML dicts, arrays, etc.). Upstream stringifies these into
                        // "[object Object]", which breaks the expr-eval pass. Instead we
                        // leave the identifier in place and feed the *resolved* value
                        // into the evaluation scope below.
                        //
                        // Pre-scan all identifier-like tokens in `contents` (not just
                        // those that survive tokenization as standalone tokens) so we
                        // also handle cases like `__read_property__(inertials,name)`
                        // where the tokenizer keeps `inertials,name` glued together.
                        const objectOverrides = {};
                        // Strip quoted strings before scanning identifiers so we don't
                        // pick up substrings like `inertials` inside a file-path literal
                        // such as `'/path/to/inertials.yaml'` — that would cause a
                        // bogus recursive unpackParams call on the matching property.
                        const scanTarget = contents.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '');
                        const identifierRegex = /\b([A-Za-z_]\w*)\b/g;
                        let identifierMatch;
                        while ((identifierMatch = identifierRegex.exec(scanTarget)) !== null) {
                            const ident = identifierMatch[1];
                            if (ident in properties && !(ident in objectOverrides)) {
                                const resolved = unpackParams(properties[ident], properties);
                                if (resolved !== null && typeof resolved === 'object') {
                                    objectOverrides[ident] = resolved;
                                }
                            }
                        }

                        const operators = /([()/*+!\-%|&=])+/g;
                        const expr = tokenize(contents)
                            .map(t => {
                                operators.lastIndex = 0;
                                if (isOperator(t)) return t;
                                if (isNumber(t)) return t;
                                if (isString(t)) return t;

                                if (t in properties) {
                                    const arg = unpackParams(properties[t], properties);
                                    if (arg !== null && typeof arg === 'object') {
                                        objectOverrides[t] = arg;
                                        return t;
                                    } else if (!isNumber(arg)) {
                                        return `"${ arg.toString().replace(/\\/g, '\\\\').replace(/"/g, '\\"') }"`;
                                    } else {
                                        return arg;
                                    }
                                } else {
                                    return t;
                                }
                            }).map(t => {
                                // add some spaces around non numbers and operators to avoid
                                // inadvertently creating a variable token.
                                operators.lastIndex = 0;
                                if (/^[^0-9.]/.test(t) && !operators.test(t)) {
                                    return ` ${ t } `;
                                } else {
                                    return t;
                                }
                            }).join('');

                        stack.pop();

                        if (isString(expr)) {
                            return expr.substring(1, expr.length - 1);
                        } else if (isNumber(expr)) {
                            return expr;
                        } else {
                            const cleanExpr = normalizeExpression(expr);
                            const evalScope = Object.keys(objectOverrides).length > 0
                                ? { ...properties, ...objectOverrides }
                                : properties;
                            return expressionParser.evaluate(cleanExpr, evalScope);
                        }
                    }
                });

                const trimmedRes = res.filter(t => {
                    if (typeof t === 'string') {
                        t = t.trim();
                    }

                    return t !== '' && t !== null && t !== undefined;
                });

                if (trimmedRes.length === 1) {
                    return trimmedRes[0];
                } else {
                    return res.join('');
                }
            }

            const stack = [];
            const allProps = mergePropertySets(globalProperties, properties);
            try {
                // fix the escaped dollar signs only at the end to prevent double evaluation and only
                // if the value is not an intermediate value like a computed property.
                let result = unpackParams(str, allProps);
                if (finalValue && typeof result === 'string') {
                    result = result.replace(/\${2}([({])/g, (val, brace) => `$${ brace }`);
                }
                return result;
            } catch (e) {
                throw new Error(`XacroParser: Failed to process expression "${ str }". \n` + e.message);
            }

        }

        // Evaluate the given node as a macro
        async function evaluateMacro(node, properties, macros, resultsList) {

            // Find the macro
            const macroName = node.tagName.replace(/^xacro:/, '');
            const macro = macros[macroName];

            if (!macro) {
                throw new Error(`XacroParser: Cannot find macro "${ macroName }"`);
            }

            if (macroDepth >= MAX_MACRO_DEPTH) {
                throw new Error(`XacroParser: Macro "${ macroName }" calls itself too deeply (more than ${ MAX_MACRO_DEPTH } levels). Check for a macro that calls itself without a stopping condition.`);
            }
            macroDepth++;
            try {
                await expandMacro(node, macro, properties, macros, resultsList);
            } finally {
                macroDepth--;
            }
        }

        async function expandMacro(node, macro, properties, macros, resultsList) {

            // Copy the properties and macros so we can modify them with
            // macro input fields and local macro definitions.
            const ogProperties = properties;
            const ogMacros = macros;
            properties = createNewPropertyScope(properties);
            macros = mergePropertySets(macros);

            // Modify the properties with macro param inputs
            let children = [];
            for (const c of elementChildren(node)) {
                await processNode(c, ogProperties, ogMacros, children);
            }
            children = children.filter(c => c.nodeType === 1);

            let blockCount = 0;
            for (const p in macro.params) {
                const param = macro.params[p];
                if (node.hasAttribute(p)) {
                    properties[p] = evaluateAttribute(node.getAttribute(p), ogProperties);
                } else if (param.type === 'BLOCK') {
                    properties[p] = [children[blockCount]];
                    blockCount++;
                } else if (param.type === 'MULTI_BLOCK') {
                    properties[p] = nodeList(children.filter(c => c.tagName === p)[0].childNodes);
                } else {
                    properties[p] = evaluateAttribute(macro.params[p].def, ogProperties);
                }
            }

            // Expand the macro
            const macroChildren = nodeList(macro.node.childNodes);
            for (const c of macroChildren) {
                const nodes = [];
                await processNode(c, properties, macros, nodes);
                resultsList.push(...nodes);
            }
        }

        /* Parsing */
        // Conver the params into an object representation
        function parseMacroParam(param) {
            const obj = {};

            // Save the type of parameter
            // - two asterisks means an element expands input multiple
            // - one asterisk means copy the first elemnt
            // - no asterisks means value param
            if (/^\*\*/.test(param)) {
                obj.type = 'MULTI_BLOCK';
            } else if (/^\*/.test(param)) {
                obj.type = 'BLOCK';
            } else {
                obj.type = 'PARAM';
            }

            // strip the asterisks
            param = param.replace(/^\*{1,2}/g, '');

            // Check if a default value is provided (= or := syntax)
            if (/:?=/.test(param)) {
                const [name, def] = param.split(/:?=/);

                // TODO: Support caret and default syntax
                if (/^\^/.test(def) || /\|/.test(def)) {
                    throw new Error(`XacroParser: ROS Jade pass-through notation not supported in macro defaults: ${ def }`);
                }

                obj.name = name;

                if (def.startsWith('\'') && def.endsWith('\'')) {
                    // strip quotes from the default value if it happens to be a string like so:
                    // a:='0.0 1.0 2.0'
                    obj.def = def.substring(1, def.length - 1);
                } else {
                    obj.def = def;
                }
            } else {
                obj.name = param;
                obj.def = null;
            }

            return obj;
        }

        // Parse a xacro:macro tag
        function parseMacro(node) {
            // get attributes
            const name = node.getAttribute('name').replace(/^xacro:/, '');
            const params = node.getAttribute('params');

            // parse params
            const inputMap = {};
            if (params) {
                // find param definitions including string values like a:='0.0 1.0 2.0'
                const inputs = params
                    .trim()
                    .match(/[^\s']+('[^']*')?/g)
                    .map(s => parseMacroParam(s));
                inputs.forEach(inp => {
                    inputMap[inp.name] = inp;
                });
            }

            return {
                name,
                node: deepClone(node, false),
                params: inputMap,
            };
        }

        // Recursively process and expand a node
        async function processNode(node, properties, macros, resultsList = []) {
            if (node.nodeType === 3) {
                const res = node.cloneNode();
                // Coerce like the DOM's textContent setter does (null → ''); xmldom
                // would keep a number as-is and fail later when serializing.
                const text = evaluateAttribute(res.textContent, properties, true);
                res.textContent = text == null ? '' : String(text);
                resultsList.push(res);
                return;
            } else if (node.nodeType !== 1) {
                resultsList.push(node.cloneNode());
                return;
            }

            let tagName = node.tagName.toLowerCase();
            if (!requirePrefix) {
                switch (tagName) {

                    case 'arg':
                    case 'property':
                    case 'macro':
                    case 'insert_block':
                    case 'if':
                    case 'unless':
                    case 'include':
                    case 'element':
                    case 'attribute':
                        tagName = `xacro:${ tagName }`;
                        break;
                    default:
                        if (tagName in macros) {
                            tagName = `xacro:${ tagName }`;
                        }
                        break;

                }
            }

            switch (tagName) {

                case 'xacro:property': {
                    removeEndCommentsFromArray(resultsList);

                    const name = node.getAttribute('name');

                    let value;
                    if (node.hasAttribute('value')) {
                        value = node.getAttribute('value');
                    } else if (node.hasAttribute('default')) {
                        value = node.getAttribute('default');
                    } else {
                        const childNodes = nodeList(node.childNodes);
                        value = [];
                        for (const c of childNodes) {
                            value.push(deepClone(c, false));
                        }
                    }

                    let scope = 'global';
                    if (localProperties) {
                        scope = node.getAttribute('scope') || 'local';
                    }

                    // PATCH: honour `lazy_eval="false"` (ROS xacro standard) to force
                    // eager evaluation; without this, objects pulled from YAML are
                    // stored as literal expression strings and downstream member
                    // accesses like `link_inertials.origin.rpy` fail.
                    const lazyEval = node.getAttribute('lazy_eval');
                    const forceEager = lazyEval === 'false';

                    // Emulated behavior here
                    // https://github.com/ros/xacro/blob/melodic-devel/src/xacro/__init__.py#L565
                    if (scope !== 'local' || forceEager) {
                        value = evaluateAttribute(value, properties);
                    }

                    if (scope === 'global') {
                        globalProperties[name] = value;
                    } else if (scope === 'parent') {
                        properties[PARENT_SCOPE][name] = value;
                    } else {
                        properties[name] = value;
                    }

                    break;
                }
                case 'xacro:macro': {
                    removeEndCommentsFromArray(resultsList);

                    const macro = parseMacro(node);
                    macros[macro.name] = macro;
                    break;
                }
                case 'xacro:insert_block': {
                    removeEndCommentsFromArray(resultsList);

                    const name = node.getAttribute('name');
                    const nodes = properties[name];

                    for (const c of nodes) {
                        await processNode(c, properties, macros, resultsList);
                    }
                    return;
                }
                case 'xacro:if':
                case 'xacro:unless': {
                    removeEndCommentsFromArray(resultsList);

                    const value = evaluateAttribute(node.getAttribute('value'), properties, true);
                    let bool = null;
                    if (!isNaN(parseFloat(value))) {
                        bool = !!parseFloat(value);
                    } else if (value === 'true' || value === 'false') {
                        bool = value === 'true';
                    } else {
                        bool = value;
                    }

                    if (tagName === 'xacro:unless') {
                        bool = !bool;
                    }

                    if (bool) {
                        const childNodes = nodeList(node.childNodes);
                        for (const c of childNodes) {
                            await processNode(c, properties, macros, resultsList);
                        }
                    }
                    return;
                }
                case 'xacro:include': {
                    removeEndCommentsFromArray(resultsList);

                    if (node.hasAttribute('ns')) {
                        throw new Error('XacroParser: xacro:include name spaces not supported.');
                    }
                    const filename = evaluateAttribute(node.getAttribute('filename'), properties, true);
                    const isAbsolute = /^[/\\]/.test(filename) || /^[a-zA-Z]+:[/\\]/.test(filename);
                    const filePath = isAbsolute ? filename : currWorkingPath + filename;

                    const includeKey = normalizeIncludePath(filePath);
                    if (includeStack.includes(includeKey)) {
                        throw new Error(`XacroParser: Include cycle: ${ [...includeStack, includeKey].join(' → ') }`);
                    }

                    const prevWorkingPath = currWorkingPath;
                    currWorkingPath = getUrlBase(filePath);
                    includeStack.push(includeKey);
                    try {
                        const includeContent = await loadInclude(filePath);
                        const childNodes = nodeList(elementChildren(includeContent)[0].childNodes);
                        for (const c of childNodes) {
                            await processNode(c, properties, macros, resultsList);
                        }
                    } finally {
                        includeStack.pop();
                        currWorkingPath = prevWorkingPath;
                    }
                    return;
                }
                case 'xacro:arg': {
                    const name = node.getAttribute('name');
                    // hasAttribute: xmldom returns '' rather than null for a missing
                    // attribute, which would hide "Undefined substitution argument".
                    argumentDefaults[name] = node.hasAttribute('default')
                        ? evaluateAttribute(node.getAttribute('default'), properties, true)
                        : null;
                    return;
                }
                case 'xacro:attribute':
                case 'xacro:element':
                    throw new Error(`XacroParser: ${ tagName } tags not supported.`);
                default: {
                    // TODO: check if there's a 'call' attribute here which indicates that
                    // a macro should be invoked?
                    if (/^xacro:/.test(tagName) || tagName in macros) {
                        removeEndCommentsFromArray(resultsList);

                        return evaluateMacro(node, properties, macros, resultsList);
                    } else {

                        const res = node.cloneNode();
                        for (let i = 0, l = res.attributes.length; i < l; i++) {
                            const attr = res.attributes[i];
                            const value = evaluateAttribute(attr.value, properties, true);
                            res.setAttribute(attr.name, String(value));
                        }

                        const childNodes = nodeList(node.childNodes);
                        const resultChildren = [];
                        for (let i = 0, l = childNodes.length; i < l; i++) {
                            await processNode(childNodes[i], properties, macros, resultChildren);
                        }
                        resultChildren.forEach(c => res.appendChild(c));
                        resultsList.push(res);
                    }
                }

            }
        }

        // Process all property and macro tags into the objects
        async function gatherPropertiesAndMacros(el, properties, macros) {
            const propertyEl = getElementsWithName(el, 'xacro:property');
            if (!requirePrefix) {
                propertyEl.push(...getElementsWithName(el, 'property'));
            }
            for (const el of propertyEl) {
                await processNode(el, properties, macros);
            }

            const macroEl = getElementsWithName(el, 'xacro:macro');
            if (!requirePrefix) {
                macroEl.push(...getElementsWithName(el, 'macro'));
            }
            for (const el of macroEl) {
                await processNode(el, properties, macros);
            }
        }

        // Process a document node with a new property and macro scope
        async function processXacro(xacro, properties, macros) {
            const res = xacro.cloneNode();
            const xacroChildren = elementChildren(xacro);
            for (let i = 0, l = xacroChildren.length; i < l; i++) {
                const child = [];
                await processNode(xacroChildren[i], properties, macros, child);

                const root = child[0];
                root.removeAttribute('xmlns:xacro');
                res.appendChild(root);
            }
            return res;
        }

        async function loadInclude(path) {

            let text;
            try {
                text = await scope.getFileContents(path);
            } catch (e) {
                throw new Error(`XacroParser: Could not load included file: ${ path }`);
            }
            return assertParsedXml(scope._createDomParser().parseFromString(text, 'text/xml'), `Included file ${ path }`);

        }

        async function loadIncludes(xacro, workingPath, results = [], ancestors = []) {

            const includeEl = getElementsWithName(xacro, 'xacro:include');
            if (!requirePrefix) {
                includeEl.push(...getElementsWithName(xacro, 'include'));
            }

            const promises = includeEl.map(el => {
                // TODO: Handle namespaces on the include.
                if (el.hasAttribute('ns')) {
                    throw new Error('XacroParser: xacro:include name spaces not supported.');
                }

                const filename = el.getAttribute('filename');
                const namespace = el.getAttribute('ns') || null;
                const isAbsolute = /^[/\\]/.test(filename) || /^[a-zA-Z]+:[/\\]/.test(filename);
                const filePath = isAbsolute ? filename : workingPath + filename;
                const includeKey = normalizeIncludePath(filePath);
                if (ancestors.includes(includeKey)) {
                    throw new Error(`XacroParser: Include cycle: ${ [...ancestors, includeKey].join(' → ') }`);
                }
                const pr = loadInclude(filePath)
                    .then(content => {
                        results.push({ filename, namespace, content });

                        const relPath = getUrlBase(filePath);
                        return loadIncludes(content, relPath, results, [...ancestors, includeKey]);
                    });
                return pr;
            });

            await Promise.all(promises);
            return results;
        }

        const scope = this;
        const inOrder = this.inOrder;

        // add a file separator to the end of the working path if it's specified
        // and doesn't have one.
        const workingPath = this.workingPath + (this.workingPath && !/[\\/]$/.test(this.workingPath) ? '/' : '');
        const requirePrefix = this.requirePrefix;
        const rospackCommands = this.rospackCommands;
        const globalMacros = {};
        const includeMap = {};
        const argumentDefaults = {};
        const globalProperties = { True: 1, False: 0 };
        globalProperties[PARENT_SCOPE] = globalProperties;

        const handleRospackCommand = (stem, ...args) => {

            let result;
            if (rospackCommands instanceof Function) {
                result = rospackCommands(stem, ...args);
            }

            if (result == null && rospackCommands != null && typeof rospackCommands[stem] === 'function') {
                result = rospackCommands[stem](...args);
            }

            if (result == null && stem === 'arg') {

                const arg = args[0];
                if (arg === undefined) {
                    throw new Error(`XacroParser: $(arg) must specify a variable name`);
                }
                result = this.arguments[arg];
                if (result == null) {
                    result = argumentDefaults[arg];
                }
                if (result == null) {
                    throw new Error(`XacroParser: Undefined substitution argument ${ arg }`);
                }

            }

            return result;

        };

        const expressionParser = this.expressionParser;
        let localProperties = this.localProperties;
        let currWorkingPath = workingPath;
        const includeStack = [];
        let macroDepth = 0;
        let content = assertParsedXml(this._createDomParser().parseFromString(data, 'text/xml'), 'The robot file');

        if (localProperties && !inOrder) {
            console.warn('XacroParser: Implicitly setting "localProperties" option to false because "inOrder" is false.');
            localProperties = false;
        }

        let inOrderPromise = null;
        if (!inOrder) {
            inOrderPromise = (async function() {
                await gatherPropertiesAndMacros(content, globalProperties, globalMacros);
                content = deepClone(content, true);

                return loadIncludes(content, workingPath)
                    .then(arr => {
                        arr.forEach(inc => {
                            // TODO: handle namespaces here when rolling up properties and macros
                            gatherPropertiesAndMacros(inc.content, globalProperties, globalMacros);
                            inc.content = deepClone(inc.content, true);
                            includeMap[inc.filename] = inc.content;
                        });
                    });
            })();
        } else {
            inOrderPromise = Promise.resolve();
        }

        await inOrderPromise;
        return processXacro(content, globalProperties, globalMacros);
    }

}
