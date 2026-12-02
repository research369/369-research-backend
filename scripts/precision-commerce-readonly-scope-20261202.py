#!/usr/bin/env python3
import json,os,pathlib,urllib.request,urllib.error
P='1b7e8df2-c4a6-4e30-9df0-101df7cfeae4'
E='d5ab8284-a530-4698-987b-6e000102c59d'
assert os.environ['RAILWAY_EXPECTED_PROJECT']==P
assert os.environ['RAILWAY_EXPECTED_ENVIRONMENT']=='commerce-staging'
assert os.environ['RAILWAY_EXPECTED_SERVICE']=='checkout-v2-commerce-staging-backend'
token=os.environ['RAILWAY_SCOPE_TOKEN']
assert token and len(token)>10
query='query { projectToken { projectId environmentId } }'
def call(q):
    request=urllib.request.Request('https://backboard.railway.com/graphql/v2',data=json.dumps({'query':q}).encode(),headers={'Project-Access-Token':token,'Content-Type':'application/json','Accept':'application/json','User-Agent':'369-Commerce-Staging-ScopeProbe/1.0'},method='POST')
    try:
        with urllib.request.urlopen(request,timeout=45) as response: value=json.load(response)
    except urllib.error.HTTPError as error:
        body=error.read(2000).decode('utf-8','replace').replace(token,'[REDACTED]')
        report={'httpStatus':error.code,'contentType':error.headers.get('Content-Type'),'server':error.headers.get('Server'),'body':body,'mutations':0}
        pathlib.Path('railway-readonly-http-error.json').write_text(json.dumps(report,indent=2)+'\n')
        print(json.dumps(report));raise SystemExit(3)
    if value.get('errors'):
        codes=[x.get('extensions',{}).get('code','GraphQLError') for x in value['errors']]
        report={'graphqlErrorCodes':codes,'messages':[x.get('message','').replace(token,'[REDACTED]')[:500] for x in value['errors']],'mutations':0}
        pathlib.Path('railway-readonly-graphql-error.json').write_text(json.dumps(report,indent=2)+'\n')
        print(json.dumps(report)); raise SystemExit(2)
    return value['data']
scope=call(query)['projectToken']
pathlib.Path('railway-readonly-scope.json').write_text(json.dumps({'scope':scope,'mutations':0},indent=2)+'\n')
assert scope['projectId']==P and scope['environmentId']==E, 'Unexpected project-token scope'
names=['Query','Mutation','Project','Environment','Service','ServiceInstance','Deployment','Variable','ServiceDomain','CustomDomain']
q='query {'+' '.join('t'+str(i)+': __type(name: '+json.dumps(n)+') { name kind fields { name args { name type { kind name ofType { kind name ofType { kind name } } } } type { kind name ofType { kind name ofType { kind name } } } } inputFields { name type { kind name ofType { kind name } } } }' for i,n in enumerate(names))+' }'
schema=call(q)
pathlib.Path('railway-readonly-schema.json').write_text(json.dumps(schema,indent=2)+'\n')
print(json.dumps({'exactProjectAndEnvironment':True,'projectId':P,'environmentId':E,'schemaTypes':names,'mutations':0,'credentialValuesExported':0}))
