<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "buttons.ftl" as buttons>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('codeInvitation'); section>
<!-- template: souverain-invitation.ftl (ADM-02, E-24 §1) -->
    <#if section = "header">
        ${msg("souverainInvitationTitre")}
    <#elseif section = "form">
        <form id="souverain-invitation-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
            <@field.input name="codeInvitation" label=msg("souverainInvitationCode") autofocus=true />
            <@buttons.loginButton />
        </form>
    </#if>
</@layout.registrationLayout>
